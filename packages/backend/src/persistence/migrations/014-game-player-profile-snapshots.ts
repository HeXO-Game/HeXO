import { ObjectId } from 'mongodb';

import {
    AUTH_ACCOUNTS_COLLECTION_NAME,
    AUTH_USERS_COLLECTION_NAME,
    GAME_HISTORY_COLLECTION_NAME,
} from '../mongoCollections';
import type { DatabaseMigration } from './types';

type UserDocument = {
    _id: ObjectId;
    image?: string | null;
};

type DiscordAccountDocument = {
    provider: string;
    userId: ObjectId;
    providerAccountId: string;
};

export const gamePlayerProfileSnapshotsMigration: DatabaseMigration = {
    id: `014-game-player-profile-snapshots`,
    description: `Backfill finished-game player Discord IDs and images from account profiles`,
    async up({ database, logger }) {
        const users = await database.collection<UserDocument>(AUTH_USERS_COLLECTION_NAME).find({}).toArray();
        const accounts = database.collection<DiscordAccountDocument>(AUTH_ACCOUNTS_COLLECTION_NAME);
        const games = database.collection(GAME_HISTORY_COLLECTION_NAME);
        let updatedProfiles = 0;

        for (const user of users) {
            const profileId = user._id.toHexString();
            const discordAccount = await accounts.findOne({
                userId: user._id,
                provider: `discord`,
            });
            const result = await games.updateMany(
                { 'players.profileId': profileId },
                {
                    $set: {
                        'players.$[player].discordId': discordAccount?.providerAccountId ?? null,
                        'players.$[player].image': user.image ?? null,
                    },
                },
                { arrayFilters: [{ 'player.profileId': profileId }] },
            );
            if (result.modifiedCount > 0) {
                updatedProfiles += 1;
            }
        }

        logger.info({ updatedProfiles }, `Backfilled finished-game player profile snapshots`);
    },
};
