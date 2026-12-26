import 'reflect-metadata';

import assert from 'node:assert/strict';
import test from 'node:test';

import type { ExpressAuthConfig } from '@auth/express';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import pino from 'pino';

import type { ServerConfig } from '../config/serverConfig';
import type { CorsConfiguration } from '../network/cors';
import type { MongoDatabase } from '../persistence/mongoClient';
import { AUTH_USERS_COLLECTION_NAME } from '../persistence/mongoCollections';
import { AuthRepository } from './authRepository';
import { AuthService } from './authService';

type SignInCallback = NonNullable<NonNullable<ExpressAuthConfig[`callbacks`]>[`signIn`]>;
type SignInParams = Parameters<SignInCallback>[0];
type UpdateUserInput = Parameters<AuthRepository[`updateUser`]>[0];

const USER_ID = `507f1f77bcf86cd799439011`;
const DISCORD_ID = `123456789012345678`;
const OLD_AVATAR_URL = `https://cdn.discordapp.com/avatars/${DISCORD_ID}/avatarhash.png`;

function createDiscordProfile(overrides: Record<string, unknown> = {}) {
    return {
        id: DISCORD_ID,
        username: `OldName`,
        discriminator: `0`,
        global_name: null,
        avatar: `avatarhash`,
        email: `player@example.com`,
        ...overrides,
    };
}

type SignInTestUser = {
    id: string;
    name: string;
    email: string;
    emailVerified: Date | null;
    image: string;
};

function createSignInParams(overrides: {
    user?: SignInTestUser;
    profile?: Record<string, unknown>;
} = {}): { params: SignInParams; user: SignInTestUser } {
    const user = overrides.user ?? {
        id: USER_ID,
        name: `OldName`,
        email: `player@example.com`,
        emailVerified: null,
        image: OLD_AVATAR_URL,
    };
    const params = {
        user,
        account: {
            provider: `discord`,
            type: `oauth`,
            providerAccountId: DISCORD_ID,
        },
        profile: createDiscordProfile(overrides.profile),
    } as unknown as SignInParams;
    return { params, user };
}

function createAuthService(updateUser: (user: UpdateUserInput) => Promise<void> = async () => {}) {
    const service = new AuthService(
        pino({ level: `silent` }),
        {
            authSecret: `test-secret`,
            discordClientId: `test-client-id`,
            discordClientSecret: `test-client-secret`,
        } as unknown as ServerConfig,
        {
            isAllowedOrigin: () => false,
        } as unknown as CorsConfiguration,
        {
            updateUser,
        } as unknown as AuthRepository,
    );
    const signIn = service.config.callbacks?.signIn;
    assert.ok(signIn, `AuthService must configure a signIn callback`);
    return signIn;
}

test(`sign-in persists a changed Discord username and updates the session user`, async () => {
    const updates: UpdateUserInput[] = [];
    const signIn = createAuthService(async (update) => {
        updates.push(update);
    });
    const { params, user } = createSignInParams({
        profile: {
            username: `NewName`,
        },
    });

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `NewName`);
    assert.equal(user.image, OLD_AVATAR_URL);
    assert.deepEqual(updates, [
        {
            id: USER_ID,
            name: `NewName`,
        },
    ]);
});

test(`sign-in persists a changed Discord avatar without rewriting an unchanged username`, async () => {
    const updates: UpdateUserInput[] = [];
    const signIn = createAuthService(async (update) => {
        updates.push(update);
    });
    const { params, user } = createSignInParams({
        profile: {
            avatar: `newavatarhash`,
        },
    });
    const expectedAvatarUrl = `https://cdn.discordapp.com/avatars/${DISCORD_ID}/newavatarhash.png`;

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `OldName`);
    assert.equal(user.image, expectedAvatarUrl);
    assert.deepEqual(updates, [
        {
            id: USER_ID,
            image: expectedAvatarUrl,
        },
    ]);
});

test(`sign-in batches Discord username and avatar changes into one user update`, async () => {
    const updates: UpdateUserInput[] = [];
    const signIn = createAuthService(async (update) => {
        updates.push(update);
    });
    const { params, user } = createSignInParams({
        profile: {
            username: `NewName`,
            avatar: `a_newanimatedavatar`,
        },
    });
    const expectedAvatarUrl = `https://cdn.discordapp.com/avatars/${DISCORD_ID}/a_newanimatedavatar.gif`;

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `NewName`);
    assert.equal(user.image, expectedAvatarUrl);
    assert.deepEqual(updates, [
        {
            id: USER_ID,
            name: `NewName`,
            image: expectedAvatarUrl,
        },
    ]);
});

test(`sign-in skips profile writes when Discord username and avatar are unchanged`, async () => {
    const updates: UpdateUserInput[] = [];
    const signIn = createAuthService(async (update) => {
        updates.push(update);
    });
    const { params, user } = createSignInParams();

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `OldName`);
    assert.equal(user.image, OLD_AVATAR_URL);
    assert.deepEqual(updates, []);
});

test(`sign-in ignores blank Discord usernames`, async () => {
    const updates: UpdateUserInput[] = [];
    const signIn = createAuthService(async (update) => {
        updates.push(update);
    });
    const { params, user } = createSignInParams({
        profile: {
            username: `   `,
        },
    });

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `OldName`);
    assert.deepEqual(updates, []);
});

test(`sign-in still succeeds when persisting Discord profile changes fails`, async () => {
    const signIn = createAuthService(async () => {
        throw new Error(`database unavailable`);
    });
    const { params, user } = createSignInParams({
        profile: {
            username: `NewName`,
        },
    });

    assert.equal(await signIn(params), true);
    assert.equal(user.name, `NewName`);
});

test(`sign-in rejects Discord profiles without an email address`, async () => {
    const signIn = createAuthService();
    const { params } = createSignInParams({
        profile: {
            email: null,
        },
    });

    await assert.rejects(async () => await signIn(params), /verified email address/);
});

test(`sign-in persists the refreshed Discord username in the user profile`, async () => {
    const server = await MongoMemoryServer.create();
    const client = new MongoClient(server.getUri());
    try {
        await client.connect();
        const database = client.db(`auth-service-test`);
        const repository = new AuthRepository(pino({ level: `silent` }), {
            getDatabase: async () => database,
        } as MongoDatabase);
        const createdUser = await repository.createUser({
            id: new ObjectId().toHexString(),
            name: `OldName`,
            email: `player@example.com`,
            emailVerified: null,
            image: OLD_AVATAR_URL,
        });
        const service = new AuthService(
            pino({ level: `silent` }),
            {
                authSecret: `test-secret`,
                discordClientId: `test-client-id`,
                discordClientSecret: `test-client-secret`,
            } as unknown as ServerConfig,
            {
                isAllowedOrigin: () => false,
            } as unknown as CorsConfiguration,
            repository,
        );
        const signIn = service.config.callbacks?.signIn;
        assert.ok(signIn);
        const { params } = createSignInParams({
            user: {
                id: createdUser.id,
                name: createdUser.name ?? ``,
                email: createdUser.email,
                emailVerified: createdUser.emailVerified,
                image: createdUser.image ?? ``,
            },
            profile: {
                username: `NewName`,
            },
        });

        assert.equal(await signIn(params), true);
        const profile = await repository.getUserProfileById(createdUser.id);
        assert.equal(profile?.username, `NewName`);
        const storedUser = await database.collection(AUTH_USERS_COLLECTION_NAME).findOne({ _id: new ObjectId(createdUser.id) });
        assert.equal(storedUser?.name, `NewName`);
    } finally {
        await client.close();
        await server.stop();
    }
});
