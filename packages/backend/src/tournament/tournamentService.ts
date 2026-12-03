import { randomUUID } from 'node:crypto';

import {
    type CreateTournamentRequest,
    type MatchClaimWinState,
    type SessionClaimWinEvent,
    type SessionInfo,
    type TournamentBracketSize,
    type SessionTournamentInfo,
    TOURNAMENT_BRACKET_SIZES,
    type TournamentActivityEntry,
    type TournamentDetail,
    type TournamentDropReason,
    type TournamentExtensionRequest,
    type TournamentFormat,
    type TournamentListingResponse,
    type TournamentMatch,
    type TournamentMatchOutcome,
    type TournamentMatchSlot,
    type TournamentNotificationEvent,
    type TournamentParticipant,
    type TournamentParticipantSwapRequest,
    type TournamentPlayerStats,
    type TournamentStanding,
    type TournamentSummary,
    type TournamentUpdatedEvent,
    type TournamentUpcomingMatch,
    type TournamentViewerState,
    type UpdateTournamentRequest,
    type SessionUpdatedEvent,
} from '@ih3t/shared';
import { Mutex } from 'async-mutex';
import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';

import { type AccountUserProfile, AuthRepository } from '../auth/authRepository';
import { DEFAULT_PLAYER_ELO, EloRepository } from '../elo/eloRepository';
import { ROOT_LOGGER } from '../logger';
import { type RequestClientInfo } from '../network/clientInfo';
import { GameHistoryRepository } from '../persistence/gameHistoryRepository';
import { SessionError, SessionManager } from '../session/sessionManager';
import type { CreateSessionParams } from '../session/types';
import { buildDoubleEliminationMatches, buildSingleEliminationMatches } from './tournamentBracket';
import { type TournamentRecord,TournamentRepository } from './tournamentRepository';
import { buildSwissRoundMatches, calculateSwissStandings } from './tournamentSwiss';
import { getMaxRematchFreeSwissRounds } from './tournamentSwissPairing';

const kTournamentSystemClient: RequestClientInfo = {
    deviceId: `tournament-system`,
    openReplaySessionId: null,
    ip: ``,
    userAgent: `tournament-system`,
    origin: ``,
    referer: null,
};

const kClaimWinCountdownMs = 30_000;
const kMissingSessionRecoveryGraceMs = 30_000;

type ActiveClaimWin = {
    tournamentId: string;
    matchId: string;
    sessionId: string;
    gameNumber: number;
    claimantProfileId: string;
    startedAt: number;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
};

export type TournamentServiceEventHandlers = {
    tournamentUpdated?: (event: TournamentUpdatedEvent) => void,
    tournamentNotification?: (profileId: string, event: TournamentNotificationEvent) => void,
    sessionUpdated?: (event: SessionUpdatedEvent) => void,
    sessionClaimWin?: (event: SessionClaimWinEvent) => void,
};

function canManageTournament(user: AccountUserProfile | null, tournament: TournamentRecord): boolean {
    if (!user) {
        return false;
    }

    if (user.role === `admin`) {
        return true;
    }

    return tournament.createdByProfileId === user.id
        || tournament.organizers?.includes(user.id) === true;
}

function isActiveParticipant(participant: TournamentParticipant): boolean {
    return participant.status !== `removed` && participant.status !== `dropped` && participant.status !== `waitlisted`;
}

function countRegisteredParticipants(tournament: TournamentRecord): number {
    return tournament.participants.filter(isActiveParticipant).length;
}

function countCheckedInParticipants(tournament: TournamentRecord): number {
    return tournament.participants.filter((participant) => isActiveParticipant(participant) && participant.checkedInAt !== null).length;
}

function isPreStartTournamentStatus(status: TournamentRecord[`status`]): boolean {
    return status === `registration-open`
        || status === `check-in-open`
        || status === `waitlist-open`;
}

function shouldEagerlyReconcileTournamentStatus(status: TournamentRecord[`status`]): boolean {
    return isPreStartTournamentStatus(status) || status === `live`;
}

function getMinimumParticipantsToStart(format: TournamentFormat): number {
    return format === `swiss` ? 2 : 4;
}

function canUserAccessTournamentRegistration(tournament: TournamentRecord, userId: string | null): boolean {
    if (!userId) {
        return false;
    }

    if (tournament.whitelist.length > 0 && !tournament.whitelist.some((entry) => entry.profileId === userId)) {
        return false;
    }

    if (tournament.blacklist.some((entry) => entry.profileId === userId)) {
        return false;
    }

    return true;
}

function getWinsRequired(bestOf: 1 | 3 | 5 | 7): number {
    return Math.floor(bestOf / 2) + 1;
}

function getExtensionGameNumber(extension: Pick<TournamentExtensionRequest, `gameNumber`>): number {
    return extension.gameNumber ?? 1;
}

function isExtensionForMatchGame(extension: TournamentExtensionRequest, matchId: string, gameNumber: number): boolean {
    return extension.matchId === matchId && getExtensionGameNumber(extension) === gameNumber;
}

function hasPendingExtensionForMatchGame(tournament: TournamentRecord, matchId: string, gameNumber: number): boolean {
    return tournament.extensionRequests.some((extension) =>
        isExtensionForMatchGame(extension, matchId, gameNumber) && extension.status === `pending`);
}

function normalizeDescription(value: string | null | undefined): string | null {
    const description = value?.trim() ?? ``;
    return description.length > 0 ? description : null;
}

function normalizeSwissRoundCountSetting(
    format: TournamentFormat,
    value: number | null | undefined,
): number | null {
    if (format !== `swiss`) {
        return null;
    }

    if (typeof value === `number` && Number.isFinite(value)) {
        return Math.max(1, Math.min(15, Math.floor(value)));
    }

    return null;
}

function resolveSwissRoundCount(
    format: TournamentFormat,
    entrantCount: number,
    value: number | null | undefined,
): number | null {
    if (format !== `swiss`) {
        return null;
    }

    if (typeof value === `number` && Number.isFinite(value)) {
        return Math.max(1, Math.min(15, Math.floor(value)));
    }

    return Math.max(1, Math.ceil(Math.log2(Math.max(2, entrantCount))));
}

function createTournamentActivity(
    actor: AccountUserProfile | null,
    type: string,
    message: string,
): TournamentActivityEntry {
    return {
        id: randomUUID(),
        timestamp: Date.now(),
        actorProfileId: actor?.id ?? null,
        actorDisplayName: actor?.username ?? `Tournament System`,
        type,
        message,
    };
}

function cloneMatch(match: TournamentMatch): TournamentMatch {
    return {
        ...match,
        slots: match.slots.map((slot) => ({
            ...slot,
            source: slot.source ? { ...slot.source } : null,
        })) as [TournamentMatchSlot, TournamentMatchSlot],
        gameIds: [...match.gameIds],
        advanceWinnerTo: match.advanceWinnerTo ? { ...match.advanceWinnerTo } : null,
        advanceLoserTo: match.advanceLoserTo ? { ...match.advanceLoserTo } : null,
    };
}

function cloneParticipant(participant: TournamentParticipant): TournamentParticipant {
    return {
        ...participant,
    };
}

function cloneActivity(activity: TournamentActivityEntry): TournamentActivityEntry {
    return {
        ...activity,
    };
}

function cloneTournament(tournament: TournamentRecord): TournamentRecord {
    return {
        ...tournament,
        timeControl: { ...tournament.timeControl },
        seriesSettings: { ...tournament.seriesSettings },
        participants: tournament.participants.map(cloneParticipant),
        matches: tournament.matches.map(cloneMatch),
        activity: tournament.activity.map(cloneActivity),
        subscriberProfileIds: [...tournament.subscriberProfileIds],
        organizers: [...tournament.organizers],
    };
}

function getParticipantSnapshot(tournament: TournamentRecord, profileId: string | null): TournamentParticipant | null {
    if (!profileId) {
        return null;
    }

    let fallback: TournamentParticipant | null = null;
    for (let index = tournament.participants.length - 1; index >= 0; index -= 1) {
        const participant = tournament.participants[index];
        if (participant?.profileId !== profileId) {
            continue;
        }

        fallback ??= participant;
        if (isActiveParticipant(participant)) {
            return participant;
        }
    }

    return fallback;
}

function getMatchById(tournament: TournamentRecord, matchId: string): TournamentMatch {
    const match = tournament.matches.find((entry) => entry.id === matchId);
    if (!match) {
        throw new SessionError(`Tournament match not found.`);
    }

    return match;
}

function matchContainsProfileId(match: TournamentMatch, profileId: string): boolean {
    return match.slots.some((slot) => slot.profileId === profileId);
}

function matchHasStarted(match: TournamentMatch): boolean {
    return match.state === `in-progress`
        || match.state === `completed`
        || match.startedAt !== null
        || match.gameIds.length > 0;
}

function getNextMatchForUser(tournament: TournamentRecord, userId: string | null): TournamentViewerState[`nextMatch`] {
    if (!userId) {
        return null;
    }

    const match = tournament.matches
        .filter((entry) => entry.state === `ready` || entry.state === `in-progress`)
        .sort((left, right) => left.round - right.round || left.order - right.order)
        .find((entry) => entry.slots.some((slot) => slot.profileId === userId));
    if (!match) {
        return null;
    }

    const opponent = match.slots.find((slot) => slot.profileId !== userId && !slot.isBye) ?? null;
    return {
        matchId: match.id,
        bracket: match.bracket,
        round: match.round,
        order: match.order,
        bestOf: match.bestOf,
        sessionId: match.sessionId,
        opponentProfileId: opponent?.profileId ?? null,
        opponentDisplayName: opponent?.displayName ?? null,
        leftWins: match.leftWins,
        rightWins: match.rightWins,
    };
}

function buildViewerState(tournament: TournamentRecord, currentUser: AccountUserProfile | null): TournamentViewerState {
    const ownParticipant = currentUser
        ? tournament.participants.find((participant) => participant.profileId === currentUser.id && isActiveParticipant(participant)) ?? null
        : null;
    const waitlistedParticipant = currentUser
        ? tournament.participants.find((p) => p.profileId === currentUser.id && p.status === `waitlisted`) ?? null
        : null;
    const isRegistrationPhase = tournament.status === `registration-open` || (tournament.status === `check-in-open` && tournament.lateRegistrationEnabled);
    const isFull = countRegisteredParticipants(tournament) >= tournament.maxPlayers;
    const canAccessRegistration = canUserAccessTournamentRegistration(tournament, currentUser?.id ?? null);
    return {
        isAuthenticated: Boolean(currentUser),
        canManage: canManageTournament(currentUser, tournament),
        isRegistered: Boolean(ownParticipant),
        isCheckedIn: ownParticipant?.checkedInAt !== null,
        canRegister: Boolean(
            currentUser
            && isRegistrationPhase
            && !ownParticipant
            && !waitlistedParticipant
            && !isFull
            && canAccessRegistration
        ),
        canCheckIn: Boolean(
            currentUser
            && (
                (tournament.status === `check-in-open` && ownParticipant?.checkInState === `pending`)
                || (tournament.status === `waitlist-open` && waitlistedParticipant)
            ),
        ),
        canWithdraw: Boolean(
            currentUser
            && (ownParticipant || waitlistedParticipant)
            && (tournament.status === `registration-open` || tournament.status === `check-in-open` || tournament.status === `waitlist-open` || tournament.status === `live`),
        ),
        isSubscribed: Boolean(currentUser && tournament.subscriberProfileIds?.includes(currentUser.id)),
        autoSubscribedOnView: false,
        isCreator: Boolean(tournament.createdByProfileId === currentUser?.id),
        isWaitlisted: Boolean(waitlistedParticipant),
        canJoinWaitlist: Boolean(
            currentUser
            && isRegistrationPhase
            && !ownParticipant
            && !waitlistedParticipant
            && isFull
            && tournament.waitlistEnabled
            && canAccessRegistration,
        ),
        nextMatch: getNextMatchForUser(tournament, currentUser?.id ?? null),
    };
}

function getMatchExtensionMinutes(tournament: TournamentRecord): number {
    return tournament.matchExtensionMinutes ?? tournament.matchJoinTimeoutMinutes;
}

function describeTournamentMatch(match: TournamentMatch): string {
    switch (match.bracket) {
        case `winners`:
            return `Winners R${match.round} M${match.order}`;
        case `losers`:
            return `Losers R${match.round} M${match.order}`;
        case `grand-final`:
            return `Grand Final`;
        case `grand-final-reset`:
            return `Grand Final Reset`;
        case `third-place`:
            return `Third-Place Match`;
        case `swiss`:
            return `Swiss R${match.round} M${match.order}`;
    }
}

function describeTournamentWinner(tournament: TournamentRecord, winnerProfileId: string | null): string {
    return winnerProfileId
        ? `${getParticipantSnapshot(tournament, winnerProfileId)?.displayName ?? `A player`} won the tournament.`
        : `The tournament ended without a champion.`;
}

function isPreStartLeaver(p: TournamentParticipant, tournament: TournamentRecord): boolean {
    if (p.removedAt === null) return false;
    if (tournament.startedAt === null) return true;
    return p.removedAt < tournament.startedAt;
}

function getTournamentStandings(tournament: TournamentRecord): TournamentStanding[] {
    if (tournament.status === `completed` && tournament.finalStandings) {
        return tournament.finalStandings;
    }

    return calculateTournamentStandings(tournament);
}

function calculateTournamentStandings(tournament: TournamentRecord): TournamentStanding[] {
    const standingsParticipants = tournament.participants.filter(
        (p) => p.status !== `removed`
            && !isPreStartLeaver(p, tournament)
            // Check-in no-shows are dropped in the same millisecond the event starts, so check for them directly.
            && !(tournament.startedAt !== null && p.checkedInAt === null),
    );

    if (tournament.format === `swiss`) {
        return calculateSwissStandings(standingsParticipants, tournament.matches, tournament.swissTiebreaks);
    }

    return calculateEliminationStandings(tournament, standingsParticipants);
}

function calculateEliminationStandings(tournament: TournamentRecord, activeParticipants = tournament.participants.filter((p) => p.status !== `removed`)): TournamentStanding[] {

    // Count wins/losses per player
    const winsByProfile = new Map<string, number>();
    const lossesByProfile = new Map<string, number>();
    // Track the highest round a player lost in (higher round = better placement)
    // For DE: track losers bracket round too
    const eliminationRound = new Map<string, { bracket: string; round: number }>();

    for (const match of tournament.matches) {
        if (match.state !== `completed`) continue;

        if (match.resultType !== `bye` && match.winnerProfileId) {
            winsByProfile.set(match.winnerProfileId, (winsByProfile.get(match.winnerProfileId) ?? 0) + 1);
        }
        if (match.loserProfileId) {
            lossesByProfile.set(match.loserProfileId, (lossesByProfile.get(match.loserProfileId) ?? 0) + 1);
            // Record elimination point (last loss = where they were knocked out)
            eliminationRound.set(match.loserProfileId, { bracket: match.bracket, round: match.round });
        }
    }

    // Find the grand final / final match winner
    const grandFinalReset = tournament.matches.find((m) => m.bracket === `grand-final-reset` && m.state === `completed`);
    const grandFinal = tournament.matches.find((m) => m.bracket === `grand-final` && m.state === `completed`);
    // A reset forfeited by both players decides nothing; the grand final result stands.
    const finalMatch = (grandFinalReset?.winnerProfileId ? grandFinalReset : null) ?? grandFinal ?? grandFinalReset;

    // For SE: final match is the highest round in winners bracket
    const winnersMatches = tournament.matches.filter((m) => m.bracket === `winners`);
    const maxWinnersRound = winnersMatches.reduce((max, m) => Math.max(max, m.round), 0);
    const seFinal = winnersMatches.find((m) => m.round === maxWinnersRound && m.state === `completed`);

    const championId = tournament.format === `double-elimination`
        ? finalMatch?.winnerProfileId ?? null
        : seFinal?.winnerProfileId ?? null;

    const runnerUpId = tournament.format === `double-elimination`
        ? finalMatch?.loserProfileId ?? null
        : seFinal?.loserProfileId ?? null;
    const thirdPlaceMatch = tournament.matches.find((match) => match.bracket === `third-place` && match.state === `completed`) ?? null;
    const thirdPlaceWinnerId = thirdPlaceMatch?.winnerProfileId ?? null;
    const fourthPlaceId = thirdPlaceMatch?.loserProfileId ?? null;

    // Assign placement scores — higher is better
    // For SE: eliminated in round R of total T rounds → placement group = T - R + 1
    //   Round T (final) loser = 2nd, Round T-1 (semi) losers = 3rd, etc.
    // For DE: losers bracket players are ranked below winners bracket same-round losers
    //   Grand final loser = 2nd
    //   Last losers round loser = 3rd
    //   Then by losers bracket round (descending), then winners bracket round (descending)

    const losersMatches = tournament.matches.filter((m) => m.bracket === `losers`);
    const maxLosersRound = losersMatches.reduce((max, m) => Math.max(max, m.round), 0);
    const matchById = new Map(tournament.matches.map((m) => [m.id, m] as const));
    const droppedProfileIds = new Set(activeParticipants.filter((p) => p.status === `dropped`).map((p) => p.profileId));

    // Highest round each player won per bracket. Byes count as progress but not as a match actually contested.
    const highestWinnersRoundWon = new Map<string, number>();
    const highestWinnersRoundContested = new Map<string, number>();
    const highestLosersRoundWon = new Map<string, number>();
    const losersRoundEnteredFrom = new Map<string, number>();
    for (const match of tournament.matches) {
        if (match.state !== `completed`) continue;

        if (match.winnerProfileId && match.bracket === `winners`) {
            highestWinnersRoundWon.set(match.winnerProfileId, Math.max(highestWinnersRoundWon.get(match.winnerProfileId) ?? 0, match.round));
            if (match.resultType !== `bye`) {
                highestWinnersRoundContested.set(match.winnerProfileId, Math.max(highestWinnersRoundContested.get(match.winnerProfileId) ?? 0, match.round));
            }
        }
        if (match.winnerProfileId && match.bracket === `losers`) {
            highestLosersRoundWon.set(match.winnerProfileId, Math.max(highestLosersRoundWon.get(match.winnerProfileId) ?? 0, match.round));
        }
        if (match.loserProfileId && match.bracket === `winners` && match.advanceLoserTo) {
            const target = matchById.get(match.advanceLoserTo.matchId);
            if (target) {
                losersRoundEnteredFrom.set(match.loserProfileId, target.round);
            }
        }
    }

    // The losers-bracket round that the losers of a given winners round drop into.
    function getLosersRoundFedBy(winnersRound: number): number {
        const feeder = winnersMatches.find((m) => m.round === winnersRound && m.advanceLoserTo);
        const target = feeder?.advanceLoserTo ? matchById.get(feeder.advanceLoserTo.matchId) : null;
        return target?.round ?? 1;
    }

    function getSingleEliminationScore(profileId: string): number {
        const elim = eliminationRound.get(profileId);
        if (elim) return elim.round;

        // Players who left while waiting for an opponent rank just above the losers of the round they won,
        // below everyone who actually played the next round.
        if (droppedProfileIds.has(profileId)) return (highestWinnersRoundContested.get(profileId) ?? 0) + 0.5;

        // Still alive: they have reached the round after their last win.
        return (highestWinnersRoundWon.get(profileId) ?? 0) + 1;
    }

    function getDoubleEliminationScore(profileId: string): number {
        const elim = eliminationRound.get(profileId);
        const losses = lossesByProfile.get(profileId) ?? 0;
        if (elim?.bracket === `losers`) return elim.round;

        const isDropped = droppedProfileIds.has(profileId);
        if (losses === 0) {
            const contested = highestWinnersRoundContested.get(profileId) ?? 0;
            if (isDropped) {
                return contested >= maxWinnersRound
                    ? maxLosersRound + 0.5
                    : getLosersRoundFedBy(contested + 1) - 0.5;
            }
            return maxLosersRound + 1 + (highestWinnersRoundWon.get(profileId) ?? 0);
        }

        // One winners-bracket loss: rank by the losers-bracket round they reached.
        const enteredRound = losersRoundEnteredFrom.get(profileId) ?? getLosersRoundFedBy(elim?.round ?? 1);
        const currentRound = Math.max(enteredRound, (highestLosersRoundWon.get(profileId) ?? 0) + 1);
        return isDropped ? currentRound - 0.5 : currentRound + 0.25;
    }

    function getPlacementScore(profileId: string): number {
        if (profileId === championId) return Number.MAX_SAFE_INTEGER;
        if (profileId === runnerUpId) return Number.MAX_SAFE_INTEGER - 1;
        if (profileId === thirdPlaceWinnerId) return Number.MAX_SAFE_INTEGER - 2;
        if (profileId === fourthPlaceId) return Number.MAX_SAFE_INTEGER - 3;

        return tournament.format === `single-elimination`
            ? getSingleEliminationScore(profileId)
            : getDoubleEliminationScore(profileId);
    }

    const standings: TournamentStanding[] = activeParticipants.map((p) => ({
        rank: 0,
        profileId: p.profileId,
        displayName: p.displayName,
        image: p.image,
        matchPoints: 0,
        wins: winsByProfile.get(p.profileId) ?? 0,
        losses: lossesByProfile.get(p.profileId) ?? 0,
        buchholz: 0,
        sonnebornBerger: 0,
        hadBye: false,
        isDropped: p.status === `dropped`,
    }));

    // Sort by placement score descending, then wins descending
    standings.sort((a, b) => {
        const scoreA = getPlacementScore(a.profileId);
        const scoreB = getPlacementScore(b.profileId);
        if (scoreA !== scoreB) return scoreB - scoreA;
        return b.wins - a.wins;
    });

    // Assign ranks — tied placement scores get the same rank
    let currentRank = 1;
    for (let i = 0; i < standings.length; i++) {
        if (i > 0) {
            const prevScore = getPlacementScore(standings[i - 1].profileId);
            const currScore = getPlacementScore(standings[i].profileId);
            if (currScore !== prevScore) {
                currentRank = i + 1;
            }
        }
        standings[i].rank = currentRank;
    }

    return standings;
}

function toSummary(tournament: TournamentRecord): TournamentSummary {
    return {
        id: tournament.id,
        name: tournament.name,
        description: tournament.description,
        kind: `community`,
        format: tournament.format,
        visibility: tournament.visibility,
        status: tournament.status,
        isPublished: tournament.isPublished,
        scheduledStartAt: tournament.scheduledStartAt,
        checkInWindowMinutes: tournament.checkInWindowMinutes,
        checkInOpensAt: tournament.checkInOpensAt,
        checkInClosesAt: tournament.checkInClosesAt,
        maxPlayers: tournament.maxPlayers,
        swissRoundCount: tournament.swissRoundCount,
        registeredCount: countRegisteredParticipants(tournament),
        checkedInCount: countCheckedInParticipants(tournament),
        createdAt: tournament.createdAt,
        updatedAt: tournament.updatedAt,
        startedAt: tournament.startedAt,
        completedAt: tournament.completedAt,
        cancelledAt: tournament.cancelledAt,
        createdByProfileId: tournament.createdByProfileId,
        createdByDisplayName: tournament.createdByDisplayName,
        timeControl: { ...tournament.timeControl },
        seriesSettings: { ...tournament.seriesSettings },
        matchJoinTimeoutMinutes: tournament.matchJoinTimeoutMinutes,
        matchExtensionMinutes: getMatchExtensionMinutes(tournament),
        lateRegistrationEnabled: tournament.lateRegistrationEnabled,
        thirdPlaceMatchEnabled: tournament.thirdPlaceMatchEnabled,
        roundDelayMinutes: tournament.roundDelayMinutes,
        waitlistEnabled: tournament.waitlistEnabled,
        waitlistCheckInMinutes: tournament.waitlistCheckInMinutes,
        waitlistOpensAt: tournament.waitlistOpensAt,
        waitlistClosesAt: tournament.waitlistClosesAt,
        waitlistedCount: tournament.participants.filter((p) => p.status === `waitlisted`).length,
        seedingMode: tournament.seedingMode,
        swissTiebreaks: tournament.swissTiebreaks,
        noShowHandling: tournament.noShowHandling,
        noShowDropAfter: tournament.noShowDropAfter,
        extensionApproval: tournament.extensionApproval,
    };
}

function resolveOrganizerNames(tournament: TournamentRecord, profileMap?: Map<string, string>): { profileId: string; displayName: string }[] {
    return tournament.organizers.map((id) => {
        const participant = tournament.participants.find((p) => p.profileId === id);
        const displayName = participant?.displayName ?? profileMap?.get(id) ?? id;
        return { profileId: id, displayName };
    });
}

function toDetail(
    tournament: TournamentRecord,
    currentUser: AccountUserProfile | null,
    profileMap?: Map<string, string>,
    autoSubscribedOnView = false,
    isMatchWaitingForPlayers?: (match: TournamentMatch) => boolean,
    getMatchClaimWinExpiresAt?: (match: TournamentMatch) => number | null,
    getMatchPresentProfileIds?: (match: TournamentMatch) => string[],
): TournamentDetail {
    return {
        ...toSummary(tournament),
        participants: tournament.participants.map(cloneParticipant),
        matches: tournament.matches.map((match) => ({
            ...cloneMatch(match),
            claimWinExpiresAt: getMatchClaimWinExpiresAt?.(match) ?? null,
            waitingForPlayers: isMatchWaitingForPlayers?.(match) ?? false,
            presentProfileIds: getMatchPresentProfileIds?.(match) ?? [],
        })),
        standings: getTournamentStandings(tournament),
        activity: tournament.activity.map(cloneActivity),
        extensionRequests: tournament.extensionRequests.map((r) => ({ ...r })),
        organizers: resolveOrganizerNames(tournament, profileMap),
        whitelist: tournament.whitelist.map((e) => ({ ...e })),
        blacklist: tournament.blacklist.map((e) => ({ ...e })),
        viewer: {
            ...buildViewerState(tournament, currentUser),
            autoSubscribedOnView,
        },
    };
}

@injectable()
export class TournamentService {
    private readonly tournamentLocks = new Map<string, Mutex>();
    private readonly activeClaimWins = new Map<string, ActiveClaimWin>();
    private readonly missingSessionFirstSeenAt = new Map<string, number>();
    /** When a timed-out match lobby was first seen with neither player in it, keyed by session and game. */
    private readonly emptyMatchFirstSeenAt = new Map<string, number>();
    private eventHandlers: TournamentServiceEventHandlers = {};
    private readonly logger: Logger;

    constructor(
        @inject(TournamentRepository) private readonly tournamentRepository: TournamentRepository,
        @inject(AuthRepository) private readonly authRepository: AuthRepository,
        @inject(SessionManager) private readonly sessionManager: SessionManager,
        @inject(GameHistoryRepository) private readonly gameHistoryRepository: GameHistoryRepository,
        @inject(ROOT_LOGGER) rootLogger: Logger,
        @inject(EloRepository) private readonly eloRepository: EloRepository,
    ) {
        this.logger = rootLogger.child({ component: `tournament-service` });
    }

    setEventHandlers(eventHandlers: TournamentServiceEventHandlers): void {
        this.eventHandlers = eventHandlers;
    }

    private isMatchWaitingForPlayers(match: TournamentMatch): boolean {
        if (match.state !== `in-progress` || !match.sessionId) {
            return false;
        }

        const session = this.sessionManager.getSessionInfo(match.sessionId);
        return session?.state.status === `lobby`;
    }

    private toDetail(
        tournament: TournamentRecord,
        currentUser: AccountUserProfile | null,
        profileMap?: Map<string, string>,
        autoSubscribedOnView = false,
    ): TournamentDetail {
        return toDetail(
            tournament,
            currentUser,
            profileMap,
            autoSubscribedOnView,
            (match) => this.isMatchWaitingForPlayers(match),
            (match) => this.getActiveClaimWinForMatch(match)?.expiresAt ?? null,
            (match) => this.getMatchPresentProfileIds(match),
        );
    }

    private getMatchPresentProfileIds(match: TournamentMatch): string[] {
        if (!this.isMatchWaitingForPlayers(match)) {
            return [];
        }

        return this.sessionManager.getSessionInfo(match.sessionId!)?.players
            .filter((player) => player.connection.status === `connected` && player.profileId !== null)
            .map((player) => player.profileId!) ?? [];
    }

    async listTournaments(currentUser: AccountUserProfile | null, pastPage = 1): Promise<TournamentListingResponse> {
        const [
            publishedTournaments, ownTournaments, pastResult,
        ] = await Promise.all([
            this.tournamentRepository.listPublishedTournaments(),
            currentUser ? this.tournamentRepository.listTournamentsForPlayer(currentUser.id) : Promise.resolve([]),
            this.tournamentRepository.listPastTournaments(currentUser?.id ?? null, pastPage, 20),
        ]);

        const seen = new Set<string>();
        const active: TournamentSummary[] = [];
        const activeRecords: TournamentRecord[] = [];
        for (const t of [...ownTournaments, ...publishedTournaments]) {
            if (seen.has(t.id) || t.status === `completed` || t.status === `cancelled`) continue;
            seen.add(t.id);
            active.push(toSummary(t));
            activeRecords.push(t);
        }

        let stats: TournamentPlayerStats | null = null;
        let upcomingMatches: TournamentUpcomingMatch[] = [];
        if (currentUser) {
            const [computedStats, matches] = await Promise.all([
                this.computePlayerStats(currentUser.id).catch(() => null),
                Promise.resolve(this.computeUpcomingMatches(activeRecords, currentUser.id)),
            ]);
            stats = computedStats;
            upcomingMatches = matches;
        }

        return {
            tournaments: active,
            past: pastResult.tournaments.map(toSummary),
            pastTotal: pastResult.total,
            stats,
            upcomingMatches,
        };
    }

    async getTournamentDetail(tournamentId: string, currentUser: AccountUserProfile | null): Promise<TournamentDetail | null> {
        const { tournament, shouldBroadcastUpdate } = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.tournamentRepository.getTournament(tournamentId);
            if (!tournament) {
                return {
                    tournament: null,
                    shouldBroadcastUpdate: false,
                };
            }

            return {
                tournament,
                shouldBroadcastUpdate: shouldEagerlyReconcileTournamentStatus(tournament.status)
                    ? await this.reconcileTournamentRecord(tournament)
                    : false,
            };
        });

        if (!tournament) {
            return null;
        }

        if (shouldBroadcastUpdate) {
            this.broadcastTournamentUpdate(tournament);
        }

        let autoSubscribedOnView = false;

        /* Auto-subscribe on view */
        if (currentUser) {
            const subs = tournament.subscriberProfileIds;
            if (!subs.includes(currentUser.id)) {
                subs.push(currentUser.id);
                tournament.subscriberProfileIds = subs;
                autoSubscribedOnView = true;
            }

            this.tournamentRepository.addSubscriber(tournamentId, currentUser.id).catch(() => { /* fire-and-forget */ });
        }

        /* Resolve organizer display names */
        const orgIds = tournament.organizers.filter(
            (id) => !tournament.participants.some((p) => p.profileId === id),
        );
        let profileMap: Map<string, string> | undefined;
        if (orgIds.length > 0) {
            const profiles = await this.authRepository.getUserProfilesByIds(orgIds);
            profileMap = new Map(
                [...profiles.entries()].map(([id, p]) => [id, p.username]),
            );
        }

        return this.toDetail(tournament, currentUser, profileMap, autoSubscribedOnView);
    }

    async createTournament(user: AccountUserProfile, request: CreateTournamentRequest): Promise<TournamentDetail> {
        if (user.role !== `admin`) {
            const activeCount = await this.tournamentRepository.countActiveTournamentsForUser(user.id);
            if (activeCount >= 6) {
                throw new SessionError(`You can have at most 6 active tournaments.`);
            }
        }

        const tournament = this.buildTournamentRecord(user, request);
        tournament.whitelist = await this.resolveAccessEntries(request.whitelist ?? []);
        tournament.blacklist = await this.resolveAccessEntries(request.blacklist ?? []);
        await this.tournamentRepository.createTournament(tournament);
        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async updateTournament(tournamentId: string, user: AccountUserProfile, update: UpdateTournamentRequest): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            await this.reconcileTournamentForMutation(tournament);

            if (tournament.status === `live` || tournament.status === `completed` || tournament.status === `cancelled`) {
                throw new SessionError(`Tournament settings can only be changed before the event goes live.`);
            }

            const nextFormat = update.format ?? tournament.format;
            const nextMaxPlayers = update.maxPlayers ?? tournament.maxPlayers;
            const currentFieldSize = countRegisteredParticipants(tournament);

            if ((nextFormat === `single-elimination` || nextFormat === `double-elimination`) && !(TOURNAMENT_BRACKET_SIZES as readonly number[]).includes(nextMaxPlayers)) {
                throw new SessionError(`Elimination formats require a bracket size of ${TOURNAMENT_BRACKET_SIZES.join(`, `)}.`);
            }

            if (nextMaxPlayers < currentFieldSize) {
                throw new SessionError(`Max players cannot be reduced below the current field size of ${currentFieldSize}.`);
            }

            tournament.name = update.name ?? tournament.name;
            tournament.description = update.description === undefined ? tournament.description : normalizeDescription(update.description);
            tournament.format = nextFormat;
            tournament.visibility = update.visibility ?? tournament.visibility;
            tournament.scheduledStartAt = update.scheduledStartAt ?? tournament.scheduledStartAt;
            tournament.checkInWindowMinutes = update.checkInWindowMinutes ?? tournament.checkInWindowMinutes;
            tournament.checkInOpensAt = Math.max(0, tournament.scheduledStartAt - tournament.checkInWindowMinutes * 60_000);
            tournament.checkInClosesAt = tournament.scheduledStartAt;
            tournament.maxPlayers = nextMaxPlayers;
            tournament.swissRoundCount = normalizeSwissRoundCountSetting(
                nextFormat,
                update.swissRoundCount === undefined ? tournament.swissRoundCount : update.swissRoundCount,
            );

            if (update.timeControl) {
                tournament.timeControl = { ...update.timeControl };
            }

            if (update.seriesSettings) {
                tournament.seriesSettings = { ...update.seriesSettings };
            }

            if (update.matchJoinTimeoutMinutes !== undefined) {
                tournament.matchJoinTimeoutMinutes = update.matchJoinTimeoutMinutes ?? tournament.matchJoinTimeoutMinutes;
            }

            if (update.matchExtensionMinutes !== undefined) {
                tournament.matchExtensionMinutes = update.matchExtensionMinutes
                    ?? tournament.matchExtensionMinutes
                    ?? tournament.matchJoinTimeoutMinutes;
            }

            if (update.lateRegistrationEnabled !== undefined) {
                tournament.lateRegistrationEnabled = update.lateRegistrationEnabled;
            }

            if (update.thirdPlaceMatchEnabled !== undefined) {
                tournament.thirdPlaceMatchEnabled = update.thirdPlaceMatchEnabled;
            }

            if (update.roundDelayMinutes !== undefined) {
                tournament.roundDelayMinutes = update.roundDelayMinutes;
            }

            if (update.waitlistEnabled !== undefined) {
                tournament.waitlistEnabled = update.waitlistEnabled;
            }

            if (update.seedingMode !== undefined) {
                tournament.seedingMode = update.seedingMode;
            }

            if (update.swissTiebreaks !== undefined) {
                tournament.swissTiebreaks = update.swissTiebreaks;
            }

            if (update.noShowHandling !== undefined) {
                tournament.noShowHandling = update.noShowHandling;
            }

            if (update.noShowDropAfter !== undefined) {
                tournament.noShowDropAfter = update.noShowDropAfter;
            }

            if (update.extensionApproval !== undefined) {
                tournament.extensionApproval = update.extensionApproval;
            }

            if (update.waitlistCheckInMinutes !== undefined) {
                tournament.waitlistCheckInMinutes = update.waitlistCheckInMinutes ?? tournament.waitlistCheckInMinutes;
            }

            if (update.whitelist !== undefined) {
                tournament.whitelist = update.whitelist
                    ? await this.resolveAccessEntries(update.whitelist)
                    : [];
            }

            if (update.blacklist !== undefined) {
                tournament.blacklist = update.blacklist
                    ? await this.resolveAccessEntries(update.blacklist)
                    : [];
            }

            tournament.kind = `community`;
            tournament.isPublished = tournament.visibility === `public`;

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `tournament-updated`, `Updated tournament settings.`));
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async registerCurrentUser(tournamentId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            await this.reconcileTournamentForMutation(tournament);
            const canRegister = tournament.status === `registration-open`
                || (tournament.status === `check-in-open` && tournament.lateRegistrationEnabled);
            if (!canRegister) {
                throw new SessionError(`Registration is closed for this tournament.`);
            }

            const existingParticipant = getParticipantSnapshot(tournament, user.id);
            if (existingParticipant && (isActiveParticipant(existingParticipant) || existingParticipant.status === `waitlisted`)) {
                throw new SessionError(`You are already registered for this tournament.`);
            }

            const isFull = countRegisteredParticipants(tournament) >= tournament.maxPlayers;
            if (isFull && !tournament.waitlistEnabled) {
                throw new SessionError(`This tournament is already full.`);
            }

            if (tournament.whitelist.length > 0 && !tournament.whitelist.some((e) => e.profileId === user.id)) {
                throw new SessionError(`You are not on the whitelist for this tournament.`);
            }

            if (tournament.blacklist.some((e) => e.profileId === user.id)) {
                throw new SessionError(`You have been blocked from this tournament.`);
            }

            const isLateReg = tournament.status === `check-in-open` && !isFull;
            const isWaitlist = isFull && tournament.waitlistEnabled;
            const now = Date.now();
            const nextRegistrationState = {
                profileId: user.id,
                discordId: user.discordId,
                displayName: user.username,
                image: user.image,
                registeredAt: now,
                checkedInAt: isLateReg ? now : null,
                seed: null,
                status: isWaitlist ? `waitlisted` : isLateReg ? `checked-in` : `registered`,
                checkInState: isLateReg ? `checked-in` : `not-open`,
                isManual: false,
                removedAt: null,
                eliminatedAt: null,
                replacedByProfileId: null,
                replacesProfileId: null,
                dropReason: null,
            } satisfies TournamentParticipant;

            if (existingParticipant) {
                Object.assign(existingParticipant, nextRegistrationState);
            } else {
                tournament.participants.push(nextRegistrationState);
            }

            tournament.updatedAt = Date.now();
            const activityMessage = isWaitlist
                ? `${user.username} joined the waitlist.`
                : `${user.username} registered for the tournament.`;
            tournament.activity.unshift(createTournamentActivity(user, isWaitlist ? `participant-waitlisted` : `participant-registered`, activityMessage));
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async reorderSeeds(tournamentId: string, orderedProfileIds: string[], user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);

            if (!canManageTournament(user, tournament)) {
                throw new SessionError(`Only organizers can reorder seeds.`);
            }
            await this.reconcileTournamentForMutation(tournament);

            if (tournament.status !== `registration-open` && tournament.status !== `check-in-open`) {
                throw new SessionError(`Seeds can only be reordered before the tournament starts.`);
            }

            if (tournament.seedingMode === `rating`) {
                throw new SessionError(`This tournament seeds players by rating when it starts.`);
            }

            const activeParticipants = tournament.participants.filter(isActiveParticipant);
            const activeIds = new Set(activeParticipants.map((p) => p.profileId));

            for (const profileId of orderedProfileIds) {
                if (!activeIds.has(profileId)) {
                    throw new SessionError(`Profile ${profileId} is not an active participant.`);
                }
            }

            // Assign seeds based on the provided order
            const orderedSet = new Set<string>();
            for (let i = 0; i < orderedProfileIds.length; i += 1) {
                const profileId = orderedProfileIds[i]!;
                if (orderedSet.has(profileId)) continue;
                orderedSet.add(profileId);
                const participant = tournament.participants.find((p) => p.profileId === profileId);
                if (participant) {
                    participant.seed = i + 1;
                }
            }

            // Clear seeds for participants not in the ordered list
            for (const participant of tournament.participants) {
                if (isActiveParticipant(participant) && !orderedSet.has(participant.profileId)) {
                    participant.seed = null;
                }
            }

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `seeds-reordered`, `${user.username} reordered the seeds.`));
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async withdrawCurrentUser(tournamentId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            await this.reconcileTournamentForMutation(tournament);
            const participant = tournament.participants.find((entry) =>
                entry.profileId === user.id && (isActiveParticipant(entry) || entry.status === `waitlisted`));
            if (!participant) {
                throw new SessionError(`You are not registered for this tournament.`);
            }

            if (!(tournament.status === `registration-open` || tournament.status === `check-in-open` || tournament.status === `waitlist-open` || tournament.status === `live`)) {
                throw new SessionError(`You can no longer withdraw from this tournament.`);
            }

            if (tournament.status !== `live`) {
                const ownMatchesStarted = tournament.matches.some((match) => matchContainsProfileId(match, user.id) && matchHasStarted(match));
                if (ownMatchesStarted) {
                    throw new SessionError(`You cannot withdraw after your tournament run has started.`);
                }
            } else if (tournament.format !== `swiss`) {
                // In brackets a player who is still in the event always occupies an unresolved match.
                const hasRemainingMatch = tournament.matches.some((match) => match.state !== `completed` && matchContainsProfileId(match, user.id));
                if (!hasRemainingMatch) {
                    throw new SessionError(`Your tournament run is already over.`);
                }
            }

            // Mark the player as dropped before forfeiting so reconciliation never advances them into new matches.
            participant.status = `dropped`;
            participant.removedAt = Date.now();
            participant.dropReason = `withdrew`;

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-withdrew`, `${user.username} withdrew from the tournament.`));
            await this.reconcileAndSaveTournamentRecord(tournament);

            // Clean up any matches created by reconciliation that still reference this player.
            if (tournament.status === `live`) {
                await this.forfeitAllMatchesForPlayer(tournament, user.id);
            }

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-withdrew`, `${user.username} withdrew from the tournament.`));
            await this.reconcileAndSaveTournamentRecord(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async checkInCurrentUser(tournamentId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            await this.reconcileTournamentForMutation(tournament);

            // Waitlist check-in: waitlisted player claiming a freed slot
            if (tournament.status === `waitlist-open`) {
                if (Date.now() >= (tournament.waitlistClosesAt ?? 0)) {
                    throw new SessionError(`Waitlist check-in has closed for this tournament.`);
                }

                const waitlistedParticipant = tournament.participants.find((p) => p.profileId === user.id && p.status === `waitlisted`);
                if (!waitlistedParticipant) {
                    throw new SessionError(`You are not on the waitlist for this tournament.`);
                }

                if (countCheckedInParticipants(tournament) >= tournament.maxPlayers) {
                    throw new SessionError(`All available spots have been claimed.`);
                }

                waitlistedParticipant.checkedInAt = Date.now();
                waitlistedParticipant.status = `checked-in`;
                waitlistedParticipant.checkInState = `checked-in`;
                tournament.updatedAt = Date.now();
                tournament.activity.unshift(createTournamentActivity(user, `waitlist-checked-in`, `${user.username} checked in from the waitlist.`));
                await this.tournamentRepository.saveTournament(tournament);
                return tournament;
            }

            if (tournament.status !== `check-in-open`) {
                throw new SessionError(`Check-in is not open for this tournament.`);
            }

            const participant = tournament.participants.find((entry) => entry.profileId === user.id && isActiveParticipant(entry));
            if (!participant) {
                throw new SessionError(`You are not registered for this tournament.`);
            }

            participant.checkedInAt = Date.now();
            participant.status = `checked-in`;
            participant.checkInState = `checked-in`;
            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-checked-in`, `${user.username} checked in.`));
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async addParticipant(tournamentId: string, user: AccountUserProfile, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            await this.reconcileTournamentForMutation(tournament);

            if (tournament.status === `live`) {
                throw new SessionError(`Use participant replacement once the tournament is live.`);
            }

            if (tournament.status === `completed` || tournament.status === `cancelled`) {
                throw new SessionError(`Participants can no longer be edited for this tournament.`);
            }

            if (countRegisteredParticipants(tournament) >= tournament.maxPlayers) {
                throw new SessionError(`This tournament is already full.`);
            }

            const profile = await this.authRepository.getUserProfileById(profileId);
            if (!profile) {
                throw new SessionError(`Player not found.`);
            }

            if (tournament.participants.some((participant) => participant.profileId === profile.id && isActiveParticipant(participant))) {
                throw new SessionError(`That player is already in the tournament.`);
            }

            tournament.participants.push({
                profileId: profile.id,
                discordId: profile.discordId,
                displayName: profile.username,
                image: profile.image,
                registeredAt: Date.now(),
                checkedInAt: null,
                seed: null,
                status: `registered`,
                checkInState: tournament.status === `check-in-open` ? `pending` : `not-open`,
                isManual: true,
                removedAt: null,
                eliminatedAt: null,
                replacedByProfileId: null,
                replacesProfileId: null,
                dropReason: null,
            });

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-added`, `${profile.username} was added to the tournament.`));
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async removeParticipant(tournamentId: string, user: AccountUserProfile, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            await this.reconcileTournamentForMutation(tournament);

            const participant = tournament.participants.find((entry) => entry.profileId === profileId && isActiveParticipant(entry));
            if (!participant) {
                throw new SessionError(`Player is not registered for this tournament.`);
            }

            // Mark the player as dropped before forfeiting so reconciliation never advances them into new matches.
            participant.status = `dropped`;
            participant.removedAt = Date.now();
            participant.dropReason = `disqualified`;

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-disqualified`, `${participant.displayName} was disqualified from the tournament.`));
            await this.reconcileAndSaveTournamentRecord(tournament);

            // After final reconcile, bracket progression may have placed the DQ'd
            // player into new matches (e.g. losers bracket slots that were TBD).
            // Run the forfeit cascade again to clean those up.
            if (tournament.status === `live`) {
                await this.forfeitAllMatchesForPlayer(tournament, profileId);
            }

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-disqualified`, `${participant.displayName} was disqualified from the tournament.`));
            await this.reconcileAndSaveTournamentRecord(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async swapParticipant(tournamentId: string, user: AccountUserProfile, request: TournamentParticipantSwapRequest): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            await this.reconcileTournamentForMutation(tournament);

            const currentParticipant = tournament.participants.find((entry) => entry.profileId === request.profileId && isActiveParticipant(entry));
            if (!currentParticipant) {
                throw new SessionError(`The original player is not part of this tournament.`);
            }

            const replacementProfile = await this.authRepository.getUserProfileById(request.replacementProfileId);
            if (!replacementProfile) {
                throw new SessionError(`Replacement player not found.`);
            }

            const conflictingParticipant = tournament.participants.find((entry) => entry.profileId === replacementProfile.id && isActiveParticipant(entry));
            if (conflictingParticipant) {
                throw new SessionError(`The replacement player is already active in this tournament.`);
            }

            if (tournament.status === `live`) {
                this.assertParticipantEditable(tournament, request.profileId);
                this.replaceProfileInMatches(
                    tournament,
                    currentParticipant.profileId,
                    replacementProfile.id,
                    replacementProfile.username,
                    replacementProfile.image,
                );
            }

            currentParticipant.status = `removed`;
            currentParticipant.removedAt = Date.now();
            currentParticipant.replacedByProfileId = replacementProfile.id;

            tournament.participants.push({
                profileId: replacementProfile.id,
                discordId: replacementProfile.discordId,
                displayName: replacementProfile.username,
                image: replacementProfile.image,
                registeredAt: Date.now(),
                checkedInAt: tournament.status === `live` || currentParticipant.checkedInAt ? Date.now() : null,
                seed: currentParticipant.seed,
                status: tournament.status === `live` || currentParticipant.checkedInAt ? `checked-in` : `registered`,
                checkInState: tournament.status === `live` || currentParticipant.checkedInAt ? `checked-in` : tournament.status === `check-in-open` ? `pending` : `not-open`,
                isManual: true,
                removedAt: null,
                eliminatedAt: null,
                replacedByProfileId: null,
                replacesProfileId: currentParticipant.profileId,
                dropReason: null,
            });

            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `participant-swapped`, `${replacementProfile.username} replaced ${currentParticipant.displayName}.`));
            await this.reconcileAndSaveTournamentRecord(tournament);
            this.emitTournamentNotification(replacementProfile.id, {
                tournamentId: tournament.id,
                kind: `participant-replaced`,
                message: `You were added to ${tournament.name}.`,
            } satisfies TournamentNotificationEvent);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async startTournament(tournamentId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const { tournament, shouldBroadcastUpdate } = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            const stateChanged = await this.reconcileTournamentForMutation(tournament);
            if (tournament.status === `live`) {
                return {
                    tournament,
                    shouldBroadcastUpdate: stateChanged,
                };
            }
            await this.startTournamentRecord(tournament, user);
            await this.tournamentRepository.saveTournament(tournament);
            return {
                tournament,
                shouldBroadcastUpdate: true,
            };
        });

        if (shouldBroadcastUpdate) {
            this.broadcastTournamentUpdate(tournament);
        }
        return this.toDetail(tournament, user);
    }

    /** Decides an unresolved match without playing it. A `null` winner forfeits it for both players. */
    async awardWalkover(tournamentId: string, matchId: string, winnerProfileId: string | null, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            if (tournament.status !== `live`) {
                throw new SessionError(`Matches can only be managed while the tournament is live.`);
            }
            const match = getMatchById(tournament, matchId);
            if (!(match.state === `ready` || match.state === `in-progress`)) {
                throw new SessionError(`Only unresolved matches can be awarded.`);
            }

            this.completeMatchSet(tournament, match, winnerProfileId, winnerProfileId === null ? `double-forfeit` : `walkover`, `forfeited`);
            tournament.activity.unshift(createTournamentActivity(
                user,
                `match-walkover`,
                winnerProfileId === null
                    ? `Forfeited ${describeTournamentMatch(match)} for both players.`
                    : `Awarded a walkover in round ${match.round}, match ${match.order}.`,
            ));
            
            await this.reconcileAndSaveTournamentRecord(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    /**
     * Changes the result of a completed match. In brackets this is only possible while no later
     * match that depends on the result has been played; those matches are reset and refilled.
     * Swiss results can always be corrected; rounds that were already paired stay as they are.
     */
    async correctMatchResult(tournamentId: string, matchId: string, winnerProfileId: string | null, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            if (tournament.status !== `live` && tournament.status !== `completed`) {
                throw new SessionError(`Results can only be corrected in live or completed tournaments.`);
            }

            const match = getMatchById(tournament, matchId);
            if (match.state !== `completed`) {
                throw new SessionError(`Only completed matches can be corrected. Award unresolved matches instead.`);
            }
            if (match.resultType === `bye`) {
                throw new SessionError(`Byes cannot be changed.`);
            }
            if (winnerProfileId !== null && !match.slots.some((slot) => slot.profileId === winnerProfileId && !slot.isBye)) {
                throw new SessionError(`Tournament match winner did not belong to the recorded player slots.`);
            }

            const dependentMatches = tournament.format === `swiss` ? [] : this.collectDependentMatches(tournament, match);
            const decidedDependent = dependentMatches.find((dependent) => this.isMatchDecidedOrPlaying(dependent));
            if (decidedDependent) {
                throw new SessionError(`${describeTournamentMatch(decidedDependent)} depends on this result and has already been played.`);
            }

            // Players removed over forfeits come back before the bracket is refilled; reconciliation
            // withdraws them again if they are still over the forfeit limit after the correction.
            for (const slot of match.slots) {
                const participant = getParticipantSnapshot(tournament, slot.profileId);
                if (participant?.status === `dropped` && (participant.dropReason === `no-shows` || participant.dropReason === `forfeited`)) {
                    participant.status = `checked-in`;
                    participant.removedAt = null;
                    participant.dropReason = null;
                }
            }

            for (const dependent of dependentMatches) {
                this.resetMatch(tournament, dependent);
            }
            tournament.matches = tournament.matches.filter((entry) => !(entry.bracket === `grand-final-reset` && entry.state === `pending` && dependentMatches.includes(entry)));

            const correctedResultType = winnerProfileId === null
                ? `double-forfeit`
                : match.gameIds.length > 0 ? `played` : `walkover`;
            this.completeMatchSet(tournament, match, winnerProfileId, correctedResultType, `forfeited`);
            match.resultCorrected = true;
            if (tournament.status === `completed`) {
                tournament.status = `live`;
                tournament.completedAt = null;
                tournament.finalStandings = null;
            }

            const winnerName = winnerProfileId ? getParticipantSnapshot(tournament, winnerProfileId)?.displayName ?? `A player` : null;
            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(
                user,
                `match-result-corrected`,
                winnerName
                    ? `Changed the result of ${describeTournamentMatch(match)}: ${winnerName} wins.`
                    : `Changed the result of ${describeTournamentMatch(match)}: forfeited by both players.`,
            ));
            await this.reconcileAndSaveTournamentRecord(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    /** Every bracket match whose players depend, directly or indirectly, on the result of `match`. */
    private collectDependentMatches(tournament: TournamentRecord, match: TournamentMatch): TournamentMatch[] {
        const dependents: TournamentMatch[] = [];
        const queue = [match];
        const visited = new Set([match.id]);
        while (queue.length > 0) {
            const source = queue.shift()!;
            for (const candidate of tournament.matches) {
                if (visited.has(candidate.id)) {
                    continue;
                }

                const isFed = candidate.slots.some((slot) => slot.source && slot.source.type !== `seed` && slot.source.matchId === source.id)
                    || (candidate.bracket === `grand-final-reset` && source.bracket === `grand-final`);
                if (isFed) {
                    visited.add(candidate.id);
                    dependents.push(candidate);
                    queue.push(candidate);
                }
            }
        }

        return dependents;
    }

    private isMatchDecidedOrPlaying(match: TournamentMatch): boolean {
        if (match.gameIds.length > 0) {
            return true;
        }

        if (match.state === `completed`) {
            return match.resultType !== `bye`;
        }

        return match.sessionId !== null && this.hasSessionGameStarted(match.sessionId);
    }

    /** A game that finished but was not reconciled yet still counts as played. */
    private hasSessionGameStarted(sessionId: string): boolean {
        const status = this.sessionManager.getSessionInfo(sessionId)?.state.status;
        return status === `in-game` || status === `finished`;
    }

    private invalidatePendingExtensions(tournament: TournamentRecord, match: TournamentMatch) {
        for (const extension of tournament.extensionRequests) {
            if (extension.matchId === match.id) {
                this.denyPendingExtension(
                    tournament,
                    extension,
                    Date.now(),
                    `extension-invalidated`,
                    `Extension request from ${extension.requestedByDisplayName} expired because the match was reset.`,
                    `Your extension request in ${tournament.name} expired because the match was reset.`,
                );
            }
        }
    }

    /** Puts an unplayed match back into its initial pending state so it is refilled from its sources. */
    private resetMatch(tournament: TournamentRecord, match: TournamentMatch) {
        this.cancelClaimWin(match.id);
        this.invalidatePendingExtensions(tournament, match);
        if (match.sessionId) {
            this.closeMatchSession(match.sessionId, { kind: `restarted` });
        }

        match.state = `pending`;
        match.sessionId = null;
        match.startedAt = null;
        match.resolvedAt = null;
        match.winnerProfileId = null;
        match.loserProfileId = null;
        match.resultType = null;
        delete match.resultCorrected;
        match.leftWins = 0;
        match.rightWins = 0;
        match.currentGameNumber = 1;
        this.hydrateMatchSlotsFromSources(tournament, match);
    }

    async reopenMatch(tournamentId: string, matchId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            if (tournament.status !== `live`) {
                throw new SessionError(`Matches can only be managed while the tournament is live.`);
            }
            const match = getMatchById(tournament, matchId);

            if (match.state === `completed` || match.state === `pending`) {
                throw new SessionError(`Only active matches can be reopened automatically in v1.`);
            }

            const oldSessionId = match.sessionId;
            match.sessionId = null;
            match.state = `ready`;
            match.startedAt = null;
            if (oldSessionId) {
                this.closeMatchSession(oldSessionId, { kind: `restarted` });
            }
            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(user, `match-reopened`, `Reopened round ${match.round}, match ${match.order}.`));
            await this.reconcileAndSaveTournamentRecord(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async cancelTournament(tournamentId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);
            if (tournament.status === `completed`) {
                throw new SessionError(`Completed tournaments cannot be cancelled.`);
            }

            this.cancelActiveClaimsForTournament(tournament);
            const now = Date.now();
            const cancelledPendingExtensions = this.cancelPendingExtensionsForTournament(tournament, now);
            tournament.status = `cancelled`;
            tournament.cancelledAt = now;
            tournament.updatedAt = now;
            this.clearTournamentSessions(tournament);
            tournament.activity.unshift(createTournamentActivity(user, `tournament-cancelled`, `Cancelled the tournament.`));
            if (cancelledPendingExtensions) {
                tournament.activity.unshift(createTournamentActivity(null, `extensions-cancelled`, `Pending extension requests were cancelled.`));
            }
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async unsubscribeFromTournament(tournamentId: string, user: AccountUserProfile, transferTo?: string): Promise<void> {
        const { tournament, shouldBroadcastUpdate } = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            const isCreator = tournament.createdByProfileId === user.id;
            const isOrganizer = tournament.organizers?.includes(user.id) === true;
            let shouldBroadcastUpdate = false;

            if (isCreator) {
                const otherOrganizers = (tournament.organizers ?? []).filter((id) => id !== user.id);
                if (otherOrganizers.length === 0 && tournament.status !== `completed` && tournament.status !== `cancelled`) {
                    throw new SessionError(`You are the only organizer. Add another organizer before unsubscribing, or cancel the tournament.`);
                }

                if (!transferTo) {
                    if (otherOrganizers.length > 0 && tournament.status !== `completed` && tournament.status !== `cancelled`) {
                        throw new SessionError(`Choose a new primary organizer before unsubscribing.`);
                    }
                } else {
                    if (!otherOrganizers.includes(transferTo)) {
                        throw new SessionError(`The selected user is not an organizer of this tournament.`);
                    }

                    const nextOwnerParticipant = tournament.participants.find((participant) => participant.profileId === transferTo) ?? null;
                    const nextOwnerProfile = nextOwnerParticipant
                        ? null
                        : await this.authRepository.getUserProfileById(transferTo);
                    tournament.createdByProfileId = transferTo;
                    tournament.createdByDisplayName = nextOwnerParticipant?.displayName
                        ?? nextOwnerProfile?.username
                        ?? tournament.createdByDisplayName;
                    tournament.organizers = otherOrganizers.filter((id) => id !== transferTo);
                    tournament.updatedAt = Date.now();
                    tournament.activity.unshift(createTournamentActivity(
                        user,
                        `organizer-transferred`,
                        `${user.username} transferred tournament ownership.`,
                    ));
                    await this.tournamentRepository.saveTournament(tournament);
                    shouldBroadcastUpdate = true;
                }
            } else if (isOrganizer) {
                tournament.organizers = (tournament.organizers ?? []).filter((id) => id !== user.id);
                tournament.updatedAt = Date.now();
                await this.tournamentRepository.saveTournament(tournament);
                shouldBroadcastUpdate = true;
            }

            await this.tournamentRepository.removeSubscriber(tournamentId, user.id);
            return {
                tournament,
                shouldBroadcastUpdate,
            };
        });

        if (shouldBroadcastUpdate) {
            this.broadcastTournamentUpdate(tournament);
        }
    }

    async grantTournamentOrganizer(tournamentId: string, user: AccountUserProfile, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);

            const profile = await this.authRepository.getUserProfileById(profileId);
            if (!profile) {
                throw new SessionError(`User not found.`);
            }

            if (!tournament.organizers.includes(profileId)) {
                tournament.organizers.push(profileId);
                tournament.updatedAt = Date.now();
                tournament.activity.unshift(createTournamentActivity(user, `organizer-added`, `Added ${profile.username} as a tournament organizer.`));
                await this.tournamentRepository.saveTournament(tournament);
            }

            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async revokeTournamentOrganizer(tournamentId: string, user: AccountUserProfile, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);

            const index = tournament.organizers.indexOf(profileId);
            if (index >= 0) {
                tournament.organizers.splice(index, 1);
                tournament.updatedAt = Date.now();
                tournament.activity.unshift(createTournamentActivity(user, `organizer-removed`, `Removed an organizer from the tournament.`));
                await this.tournamentRepository.saveTournament(tournament);
            }

            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async reconcileAllTournaments(): Promise<void> {
        const tournaments = await this.tournamentRepository.listReconciliableTournaments();
        for (const tournament of tournaments) {
            /* A failure in one tournament must not stall reconciliation for every tournament after it. */
            try {
                await this.withTournamentLock(tournament.id, async () => {
                    const latest = await this.requireTournament(tournament.id);
                    const previousUpdatedAt = latest.updatedAt;
                    await this.reconcileTournamentRecord(latest);
                    if (latest.updatedAt !== previousUpdatedAt) {
                        this.broadcastTournamentUpdate(latest);
                    }
                });
            } catch (error: unknown) {
                this.logger.error({ err: error, event: `tournament.reconcile.failed`, tournamentId: tournament.id }, `Failed to reconcile tournament`);
            }
        }
    }

    private buildTournamentRecord(user: AccountUserProfile, request: CreateTournamentRequest): TournamentRecord {
        const now = Date.now();
        const format = request.format ?? `double-elimination`;

        if (format === `single-elimination` || format === `double-elimination`) {
            if (!(TOURNAMENT_BRACKET_SIZES as readonly number[]).includes(request.maxPlayers)) {
                throw new SessionError(`Elimination formats require a bracket size of ${TOURNAMENT_BRACKET_SIZES.join(`, `)}.`);
            }
        } else if (request.maxPlayers < 2) {
            throw new SessionError(`At least 2 players are required.`);
        }
        const swissRoundCount = normalizeSwissRoundCountSetting(format, request.swissRoundCount);

        return {
            version: 1,
            id: randomUUID(),
            name: request.name,
            description: normalizeDescription(request.description),
            kind: `community`,
            format,
            visibility: request.visibility,
            status: `registration-open`,
            isPublished: request.visibility === `public`,
            scheduledStartAt: request.scheduledStartAt,
            checkInWindowMinutes: request.checkInWindowMinutes,
            checkInOpensAt: Math.max(0, request.scheduledStartAt - request.checkInWindowMinutes * 60_000),
            checkInClosesAt: request.scheduledStartAt,
            maxPlayers: request.maxPlayers,
            swissRoundCount,
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            completedAt: null,
            cancelledAt: null,
            createdByProfileId: user.id,
            createdByDisplayName: user.username,
            timeControl: { ...request.timeControl },
            seriesSettings: { ...request.seriesSettings },
            matchJoinTimeoutMinutes: request.matchJoinTimeoutMinutes ?? 5,
            matchExtensionMinutes: request.matchExtensionMinutes ?? request.matchJoinTimeoutMinutes ?? 5,
            lateRegistrationEnabled: request.lateRegistrationEnabled ?? false,
            thirdPlaceMatchEnabled: request.thirdPlaceMatchEnabled ?? false,
            roundDelayMinutes: request.roundDelayMinutes ?? 0,
            waitlistEnabled: request.waitlistEnabled ?? false,
            waitlistCheckInMinutes: request.waitlistCheckInMinutes ?? 5,
            waitlistOpensAt: null,
            waitlistClosesAt: null,
            participants: [],
            matches: [],
            extensionRequests: [],
            subscriberProfileIds: [],
            organizers: [],
            whitelist: [],
            blacklist: [],
            seedingMode: request.seedingMode ?? `registration`,
            swissTiebreaks: request.swissTiebreaks ?? `classic`,
            noShowHandling: request.noShowHandling ?? `manual`,
            noShowDropAfter: request.noShowDropAfter ?? 0,
            extensionApproval: request.extensionApproval ?? `organizer`,
            finalStandings: null,
            activity: [
                createTournamentActivity(
                    user,
                    `tournament-created`,
                    `Created a new tournament.`,
                ),
            ],
        };
    }

    private getCheckedInParticipants(tournament: TournamentRecord): TournamentParticipant[] {
        return tournament.participants
            .filter((participant) => isActiveParticipant(participant) && participant.checkedInAt !== null)
            .sort((left, right) =>
                (left.seed ?? Number.MAX_SAFE_INTEGER) - (right.seed ?? Number.MAX_SAFE_INTEGER)
                || left.registeredAt - right.registeredAt
                || left.displayName.localeCompare(right.displayName));
    }

    private async startTournamentRecord(tournament: TournamentRecord, actor: AccountUserProfile | null): Promise<void> {
        if (tournament.status !== `check-in-open`) {
            throw new SessionError(`Tournament check-in must be open before the event can start.`);
        }

        let checkedInParticipants = this.getCheckedInParticipants(tournament);
        const minimumParticipantsToStart = getMinimumParticipantsToStart(tournament.format);
        if (checkedInParticipants.length < minimumParticipantsToStart) {
            throw new SessionError(`At least ${minimumParticipantsToStart} checked-in player${minimumParticipantsToStart === 1 ? `` : `s`} are required to start the tournament.`);
        }

        if (tournament.seedingMode === `rating`) {
            checkedInParticipants = await this.sortByRating(checkedInParticipants);
            tournament.activity.unshift(createTournamentActivity(null, `seeded-by-rating`, `Seeded ${checkedInParticipants.length} players by rating.`));
        }

        const seededParticipants = checkedInParticipants.map((participant, index) => ({
            ...participant,
            seed: index + 1,
        }));

        for (const participant of tournament.participants) {
            const seededParticipant = seededParticipants.find((entry) => entry.profileId === participant.profileId) ?? null;
            participant.seed = seededParticipant?.seed ?? participant.seed;
            if (seededParticipant) {
                participant.status = `checked-in`;
                participant.checkInState = `checked-in`;
            } else if (participant.status !== `removed`) {
                participant.status = `dropped`;
                participant.removedAt ??= Date.now();
                if (participant.checkedInAt === null) {
                    participant.checkInState = `missed`;
                }
            }
        }

        const requestedSwissRoundCount = resolveSwissRoundCount(
            tournament.format,
            checkedInParticipants.length,
            tournament.swissRoundCount,
        );
        tournament.swissRoundCount = requestedSwissRoundCount === null
            ? null
            : Math.min(requestedSwissRoundCount, getMaxRematchFreeSwissRounds(checkedInParticipants.length));
        if (requestedSwissRoundCount !== null && tournament.swissRoundCount !== requestedSwissRoundCount) {
            tournament.activity.unshift(createTournamentActivity(
                null,
                `swiss-rounds-capped`,
                `Reduced the Swiss rounds from ${requestedSwissRoundCount} to ${tournament.swissRoundCount}: ${checkedInParticipants.length} players can only play ${tournament.swissRoundCount} rounds without rematches.`,
            ));
        }

        if (tournament.format === `single-elimination` || tournament.format === `double-elimination`) {
            const bracketSize = this.getTournamentBracketSize(checkedInParticipants.length, tournament.maxPlayers) as TournamentBracketSize;
            const seeded = seededParticipants.map((participant) => ({
                profileId: participant.profileId,
                displayName: participant.displayName,
                image: participant.image,
                seed: participant.seed,
            }));
            tournament.matches = tournament.format === `single-elimination`
                ? buildSingleEliminationMatches(seeded, bracketSize, tournament.seriesSettings, tournament.thirdPlaceMatchEnabled)
                : buildDoubleEliminationMatches(seeded, bracketSize, tournament.seriesSettings);
        } else {
            const swissRoundCount = tournament.swissRoundCount ?? 1;
            tournament.matches = buildSwissRoundMatches({
                participants: seededParticipants.map((participant) => ({
                    ...participant,
                    seed: participant.seed ?? 1,
                })),
                existingMatches: [],
                round: 1,
                totalRounds: swissRoundCount,
                seriesSettings: tournament.seriesSettings,
                tiebreaks: tournament.swissTiebreaks,
            });
        }

        tournament.status = `live`;
        tournament.startedAt = Date.now();
        tournament.updatedAt = Date.now();
        tournament.activity.unshift(createTournamentActivity(actor, `tournament-started`, `Started the tournament.`));
        await this.reconcileLiveTournamentRecord(tournament);
        this.refreshParticipantStatuses(tournament);

        for (const participant of seededParticipants) {
            this.emitTournamentNotification(participant.profileId, {
                tournamentId: tournament.id,
                kind: `tournament-started`,
                message: `${tournament.name} has started.`,
            } satisfies TournamentNotificationEvent);
        }
    }

    /** Highest rated first; players without a rating count as new players. Ties keep their current order. */
    private async sortByRating(participants: TournamentParticipant[]): Promise<TournamentParticipant[]> {
        const ratings = await this.eloRepository.getPlayerRatings(participants.map((participant) => participant.profileId));
        const getElo = (profileId: string) => ratings.get(profileId)?.eloScore ?? DEFAULT_PLAYER_ELO;
        return participants
            .map((participant, index) => ({ participant, index }))
            .sort((left, right) => getElo(right.participant.profileId) - getElo(left.participant.profileId) || left.index - right.index)
            .map(({ participant }) => participant);
    }

    private getTournamentBracketSize(entrants: number, maxPlayers: number): number {
        const size = TOURNAMENT_BRACKET_SIZES.find((candidate) => candidate >= entrants) ?? TOURNAMENT_BRACKET_SIZES[TOURNAMENT_BRACKET_SIZES.length - 1];
        return Math.min(size, maxPlayers);
    }

    private async reconcileTournamentForMutation(tournament: TournamentRecord): Promise<boolean> {
        if (!isPreStartTournamentStatus(tournament.status)) {
            return false;
        }

        return await this.reconcileTournamentRecord(tournament);
    }

    private async reconcileTournamentRecord(tournament: TournamentRecord): Promise<boolean> {
        const changed = await this.applyTournamentReconciliation(tournament);
        if (changed) {
            await this.tournamentRepository.saveTournament(tournament);
        }

        return changed;
    }

    private async reconcileAndSaveTournamentRecord(tournament: TournamentRecord): Promise<boolean> {
        const changed = await this.applyTournamentReconciliation(tournament);
        await this.tournamentRepository.saveTournament(tournament);
        return changed;
    }

    private async applyTournamentReconciliation(tournament: TournamentRecord): Promise<boolean> {
        const now = Date.now();
        let changed = false;

        if (tournament.status === `registration-open` && now >= tournament.checkInOpensAt) {
            tournament.status = `check-in-open`;
            tournament.updatedAt = now;
            tournament.activity.unshift(createTournamentActivity(null, `check-in-opened`, `Tournament check-in is now open.`));

            const minimumParticipantsToStart = getMinimumParticipantsToStart(tournament.format);
            const registeredCount = countRegisteredParticipants(tournament);
            if (registeredCount < minimumParticipantsToStart) {
                tournament.activity.unshift(createTournamentActivity(
                    null, `low-registration-warning`,
                    `Only ${registeredCount} player${registeredCount === 1 ? `` : `s`} registered — at least ${minimumParticipantsToStart} ${minimumParticipantsToStart === 1 ? `is` : `are`} needed to start.`,
                ));
                // Notify organizers
                const organizerIds = [tournament.createdByProfileId, ...tournament.organizers];
                for (const orgId of new Set(organizerIds)) {
                    this.emitTournamentNotification(orgId, {
                        tournamentId: tournament.id,
                        kind: `low-registration`,
                        message: `"${tournament.name}" has only ${registeredCount} player${registeredCount === 1 ? `` : `s`} registered. At least ${minimumParticipantsToStart} ${minimumParticipantsToStart === 1 ? `is` : `are`} needed.`,
                    } satisfies TournamentNotificationEvent);
                }
            }

            for (const participant of tournament.participants) {
                if (participant.status === `registered`) {
                    participant.checkInState = `pending`;
                }
            }
            changed = true;
        }

        if (tournament.status === `check-in-open` && now >= tournament.scheduledStartAt) {
            // Drop no-shows
            let droppedCount = 0;
            for (const participant of tournament.participants) {
                if (participant.checkedInAt === null && participant.status === `registered`) {
                    participant.status = `dropped`;
                    participant.checkInState = `missed`;
                    participant.removedAt ??= now;
                    droppedCount += 1;
                    changed = true;
                }
            }

            const hasWaitlistedPlayers = tournament.participants.some((p) => p.status === `waitlisted`);
            if (droppedCount > 0 && hasWaitlistedPlayers && tournament.waitlistEnabled) {
                // Open waitlist window instead of starting immediately
                tournament.status = `waitlist-open`;
                tournament.waitlistOpensAt = now;
                tournament.waitlistClosesAt = now + tournament.waitlistCheckInMinutes * 60_000;
                tournament.updatedAt = now;
                tournament.activity.unshift(createTournamentActivity(
                    null, `waitlist-opened`,
                    `${droppedCount} player${droppedCount === 1 ? `` : `s`} didn't check in. Waitlist check-in is open for ${tournament.waitlistCheckInMinutes} minute${tournament.waitlistCheckInMinutes === 1 ? `` : `s`}.`,
                ));

                // Notify waitlisted players
                for (const participant of tournament.participants) {
                    if (participant.status === `waitlisted`) {
                        this.emitTournamentNotification(participant.profileId, {
                            tournamentId: tournament.id,
                            kind: `waitlist-open`,
                            message: `Spots opened up in "${tournament.name}"! Check in now to claim a spot.`,
                        } satisfies TournamentNotificationEvent);
                    }
                }
                changed = true;
            } else if (countCheckedInParticipants(tournament) >= getMinimumParticipantsToStart(tournament.format)) {
                // Drop remaining waitlisted players
                for (const participant of tournament.participants) {
                    if (participant.status === `waitlisted`) {
                        participant.status = `dropped`;
                        participant.removedAt ??= now;
                    }
                }
                await this.startTournamentRecord(tournament, null);
                changed = true;
            } else {
                tournament.status = `cancelled`;
                tournament.cancelledAt = now;
                tournament.activity.unshift(createTournamentActivity(
                    null,
                    `tournament-cancelled`,
                    `Cancelled automatically — fewer than ${getMinimumParticipantsToStart(tournament.format)} player${getMinimumParticipantsToStart(tournament.format) === 1 ? `` : `s`} checked in.`,
                ));
                changed = true;
            }
        }

        if (tournament.status === `waitlist-open` && now >= (tournament.waitlistClosesAt ?? 0)) {
            // Waitlist window has closed — drop remaining waitlisted players and start
            for (const participant of tournament.participants) {
                if (participant.status === `waitlisted`) {
                    participant.status = `dropped`;
                    participant.removedAt ??= now;
                }
            }

            if (countCheckedInParticipants(tournament) >= getMinimumParticipantsToStart(tournament.format)) {
                tournament.status = `check-in-open`;
                tournament.waitlistOpensAt = null;
                tournament.waitlistClosesAt = null;
                tournament.activity.unshift(createTournamentActivity(null, `waitlist-closed`, `Waitlist check-in closed.`));
                await this.startTournamentRecord(tournament, null);
                changed = true;
            } else {
                tournament.status = `cancelled`;
                tournament.cancelledAt = now;
                tournament.activity.unshift(createTournamentActivity(
                    null,
                    `tournament-cancelled`,
                    `Cancelled automatically — fewer than ${getMinimumParticipantsToStart(tournament.format)} player${getMinimumParticipantsToStart(tournament.format) === 1 ? `` : `s`} checked in after waitlist.`,
                ));
                changed = true;
            }
        }

        if (tournament.status === `live`) {
            changed = await this.reconcileLiveTournamentRecord(tournament) || changed;
            const timeoutsChanged = this.checkMatchTimeouts(tournament);
            if (timeoutsChanged && tournament.status === `live`) {
                // A no-show may have decided a match; let the bracket or the next swiss round follow right away.
                await this.reconcileLiveTournamentRecord(tournament);
            }
            changed = timeoutsChanged || changed;
        }

        changed = this.refreshParticipantStatuses(tournament) || changed;

        if (tournament.activity.length > 200) {
            tournament.activity = tournament.activity.slice(0, 200);
            changed = true;
        }

        if (changed) {
            tournament.updatedAt = Date.now();
        }

        return changed;
    }

    private getRoundDelayDependencyMatches(tournament: TournamentRecord, match: TournamentMatch): TournamentMatch[] {
        if (match.bracket === `grand-final-reset`) {
            return tournament.matches.filter((entry) => entry.bracket === `grand-final`);
        }

        const dependencyIds = new Set(match.slots.flatMap((slot) => {
            const source = slot.source;
            if (!source || source.type === `seed`) {
                return [];
            }

            return [source.matchId];
        }));
        if (dependencyIds.size > 0) {
            return tournament.matches.filter((entry) => dependencyIds.has(entry.id));
        }

        if (match.round <= 1) {
            return [];
        }

        return tournament.matches.filter(
            (entry) => entry.bracket === match.bracket && entry.round === match.round - 1,
        );
    }

    private canMatchBecomeReady(tournament: TournamentRecord, match: TournamentMatch): boolean {
        if (tournament.roundDelayMinutes <= 0) return true;

        const previousRoundMatches = this.getRoundDelayDependencyMatches(tournament, match);
        if (previousRoundMatches.length === 0) return true;

        const allPreviousCompleted = previousRoundMatches.every((m) => m.state === `completed`);
        if (!allPreviousCompleted) return true;

        const latestResolvedAt = Math.max(...previousRoundMatches.map((m) => m.resolvedAt ?? 0));
        return Date.now() >= latestResolvedAt + tournament.roundDelayMinutes * 60_000;
    }

    private async reconcileLiveTournamentRecord(tournament: TournamentRecord): Promise<boolean> {
        // Withdraw players over the forfeit limit before the next round is paired or the bracket advances.
        const droppedPlayers = this.applyNoShowDrops(tournament);
        let changed: boolean;
        if (tournament.format === `swiss`) {
            changed = await this.reconcileSwissTournament(tournament);
        } else if (tournament.format === `single-elimination`) {
            changed = await this.reconcileSingleEliminationTournament(tournament);
        } else {
            changed = await this.reconcileDoubleEliminationTournament(tournament);
        }

        return changed || droppedPlayers;
    }

    private async reconcileSingleEliminationTournament(tournament: TournamentRecord): Promise<boolean> {
        let changed = false;
        let shouldContinue = true;

        while (shouldContinue) {
            shouldContinue = false;
            const winnersMatches = tournament.matches
                .filter((m) => m.bracket === `winners` || m.bracket === `third-place`)
                .sort((a, b) => a.round - b.round || a.order - b.order);

            for (const match of winnersMatches) {
                if (match.state === `pending`) {
                    const hydrated = this.hydrateMatchSlotsFromSources(tournament, match);
                    changed ||= hydrated;

                    const bothFilled = match.slots.every((s) => s.profileId !== null);
                    const hasBye = match.slots.some((s) => s.isBye);

                    if (bothFilled && !hasBye && this.canMatchBecomeReady(tournament, match)) {
                        match.state = `ready`;
                        changed = true;
                    } else if (hasBye && match.slots.some((s) => s.profileId && !s.isBye)) {
                        const actualPlayer = match.slots.find((s) => s.profileId && !s.isBye)!;
                        this.completeMatchSet(tournament, match, actualPlayer.profileId!, `bye`);
                        changed = true;
                        shouldContinue = true;
                        continue;
                    } else if (match.slots.every((s) => s.isBye)) {
                        this.completeEmptyMatch(match);
                        changed = true;
                        shouldContinue = true;
                        continue;
                    }
                }

                if (match.state === `ready` || match.state === `in-progress`) {
                    const matchChanged = await this.reconcileSessionForMatch(tournament, match);
                    changed ||= matchChanged;
                    if (match.winnerProfileId) {
                        shouldContinue = true;
                    }
                }
            }
        }

        return this.ensureSingleEliminationTournamentCompletion(tournament) || changed;
    }

    private ensureSingleEliminationTournamentCompletion(tournament: TournamentRecord): boolean {
        if (tournament.status !== `live`) return false;

        // Find the final match (highest round, winners bracket)
        const winnersMatches = tournament.matches.filter((m) => m.bracket === `winners`);
        const maxRound = Math.max(0, ...winnersMatches.map((m) => m.round));
        const finalMatch = winnersMatches.find((m) => m.round === maxRound);

        // A final without a winner (both forfeited, or nobody left to play it) still ends the event.
        if (!finalMatch || finalMatch.state !== `completed`) {
            return false;
        }

        // If third-place match is enabled, it must also be completed
        if (tournament.thirdPlaceMatchEnabled) {
            const thirdPlaceMatch = tournament.matches.find((m) => m.bracket === `third-place`);
            if (thirdPlaceMatch && thirdPlaceMatch.state !== `completed`) {
                return false;
            }
        }

        tournament.status = `completed`;
        tournament.completedAt = Date.now();
        tournament.updatedAt = Date.now();
        tournament.finalStandings = calculateTournamentStandings(tournament);
        tournament.activity.unshift(createTournamentActivity(
            null,
            `tournament-completed`,
            describeTournamentWinner(tournament, finalMatch.winnerProfileId),
        ));
        return true;
    }

    private async reconcileDoubleEliminationTournament(tournament: TournamentRecord): Promise<boolean> {
        let changed = false;
        let shouldContinue = true;
        while (shouldContinue) {
            shouldContinue = false;
            for (const match of tournament.matches) {
                if (match.state === `pending`) {
                    // Only pending matches follow their sources; resolved matches keep the players who actually played them.
                    changed = this.hydrateMatchSlotsFromSources(tournament, match) || changed;

                    const actualPlayers = match.slots.filter((slot) => slot.profileId !== null);
                    const byeSlots = match.slots.filter((slot) => slot.isBye);
                    if (actualPlayers.length === 2 && this.canMatchBecomeReady(tournament, match)) {
                        match.state = `ready`;
                        changed = true;
                    } else if (actualPlayers.length === 1 && byeSlots.length === 1) {
                        this.completeMatchSet(tournament, match, actualPlayers[0].profileId!, `bye`);
                        shouldContinue = true;
                        changed = true;
                        continue;
                    } else if (byeSlots.length === 2) {
                        this.completeEmptyMatch(match);
                        shouldContinue = true;
                        changed = true;
                        continue;
                    }
                }

                if (match.state === `ready` || match.state === `in-progress`) {
                    const matchChanged = await this.reconcileSessionForMatch(tournament, match);
                    changed ||= matchChanged;
                    if (match.winnerProfileId) {
                        shouldContinue = true;
                    }
                }
            }
        }

        return this.ensureDoubleEliminationTournamentCompletion(tournament) || changed;
    }

    private async reconcileSwissMatches(tournament: TournamentRecord, matches: TournamentMatch[]): Promise<boolean> {
        let changed = false;
        for (const match of matches) {
            if (match.state === `pending`) {
                const actualPlayers = match.slots.filter((slot) => slot.profileId !== null);
                const byeSlots = match.slots.filter((slot) => slot.isBye);
                if (actualPlayers.length === 2 && this.canMatchBecomeReady(tournament, match)) {
                    match.state = `ready`;
                    changed = true;
                } else if (actualPlayers.length === 1 && byeSlots.length === 1) {
                    this.completeMatchSet(tournament, match, actualPlayers[0].profileId!, `bye`);
                    changed = true;
                    continue;
                }
            }

            if (match.state === `ready` || match.state === `in-progress`) {
                changed = await this.reconcileSessionForMatch(tournament, match) || changed;
            }
        }

        return changed;
    }

    private async reconcileSwissTournament(tournament: TournamentRecord): Promise<boolean> {
        const swissMatches = tournament.matches
            .filter((match) => match.bracket === `swiss`)
            .sort((left, right) => left.round - right.round || left.order - right.order);
        let changed = await this.reconcileSwissMatches(tournament, swissMatches);

        const currentRound = Math.max(0, ...swissMatches.map((match) => match.round));
        const totalRounds = tournament.swissRoundCount ?? 0;
        if (currentRound > 0) {
            const currentRoundMatches = swissMatches.filter((match) => match.round === currentRound);
            const allCurrentRoundMatchesCompleted = currentRoundMatches.length > 0 && currentRoundMatches.every((match) => match.state === `completed`);
            const nextRoundAlreadyExists = swissMatches.some((match) => match.round === currentRound + 1);

            if (allCurrentRoundMatchesCompleted && currentRound < totalRounds && !nextRoundAlreadyExists) {
                const activeParticipants = tournament.participants
                    .filter((participant) => isActiveParticipant(participant) && participant.checkedInAt !== null && participant.seed !== null)
                    .map((participant) => ({
                        ...participant,
                        seed: participant.seed ?? 1,
                    }));

                if (activeParticipants.length >= 2) {
                    const nextRoundMatches = buildSwissRoundMatches({
                        participants: activeParticipants,
                        existingMatches: swissMatches,
                        round: currentRound + 1,
                        totalRounds,
                        seriesSettings: tournament.seriesSettings,
                        tiebreaks: tournament.swissTiebreaks,
                    });
                    tournament.matches.push(...nextRoundMatches);
                    tournament.activity.unshift(createTournamentActivity(null, `swiss-round-created`, `Created Swiss round ${currentRound + 1}.`));
                    // Start the new round right away instead of on the next reconciliation tick.
                    await this.reconcileSwissMatches(tournament, nextRoundMatches);
                    changed = true;
                }
            }
        }

        return this.ensureSwissTournamentCompletion(tournament) || changed;
    }

    private hydrateMatchSlotsFromSources(tournament: TournamentRecord, match: TournamentMatch): boolean {
        let changed = false;
        for (const [slotIndex, slot] of match.slots.entries()) {
            const source = slot.source;
            if (!source || source.type === `seed`) {
                continue;
            }

            const sourceMatch = tournament.matches.find((entry) => entry.id === source.matchId);
            if (sourceMatch?.state !== `completed`) {
                continue;
            }

            const profileId = source.type === `winner`
                ? sourceMatch.winnerProfileId
                : sourceMatch.loserProfileId;
            const participant = getParticipantSnapshot(tournament, profileId);
            const isDropped = participant && !isActiveParticipant(participant);
            const nextSlot: TournamentMatchSlot = participant && !isDropped
                ? {
                    source,
                    profileId: participant.profileId,
                    displayName: participant.displayName,
                    image: participant.image,
                    seed: participant.seed,
                    isBye: false,
                }
                : {
                    source,
                    profileId: null,
                    displayName: `BYE`,
                    image: null,
                    seed: null,
                    isBye: true,
                };

            const currentSlot = match.slots[slotIndex];
            if (
                currentSlot.profileId !== nextSlot.profileId
                || currentSlot.isBye !== nextSlot.isBye
                || currentSlot.displayName !== nextSlot.displayName
            ) {
                match.slots[slotIndex] = nextSlot;
                changed = true;
            }
        }

        return changed;
    }

    private async reconcileSessionForMatch(tournament: TournamentRecord, match: TournamentMatch): Promise<boolean> {
        if (match.sessionId) {
            const session = this.sessionManager.getSessionInfo(match.sessionId);
            if (session) {
                this.missingSessionFirstSeenAt.delete(match.sessionId);
                if (session.state.status === `finished`) {
                    if (session.state.finishReason === `aborted`) {
                        match.sessionId = null;
                        match.state = `ready`;
                        match.startedAt = null;
                        return true;
                    }
                    const winnerProfileId = this.resolveProfileIdFromFinishedSession(session, session.state.winningPlayerId);
                    if (!winnerProfileId) {
                        /* Terminated games, or games both players left, have no winner. Replay the game instead of wedging the match. */
                        this.logger.warn({
                            event: `tournament.game.no-result`,
                            tournamentId: tournament.id,
                            matchId: match.id,
                            sessionId: match.sessionId,
                            finishReason: session.state.finishReason,
                        }, `Tournament game finished without a winner; replaying it`);
                        tournament.activity.unshift(createTournamentActivity(
                            null,
                            `game-replayed`,
                            `${describeTournamentMatch(match)} game ${match.currentGameNumber} ended without a result and will be replayed.`,
                        ));
                        match.sessionId = null;
                        match.state = `ready`;
                        match.startedAt = null;
                        return true;
                    }

                    const appliedGame = this.applyFinishedGameToMatch(tournament, match, session.state.gameId, winnerProfileId);
                    if (appliedGame) {
                        return true;
                    }

                    match.sessionId = null;
                    match.state = `ready`;
                    match.startedAt = null;
                    return true;
                }

                if (match.state !== `in-progress`) {
                    const matchStartedAt = match.startedAt ?? Date.now();
                    match.state = `in-progress`;
                    match.startedAt = matchStartedAt;
                    this.syncSessionTournamentInfo(tournament, match);
                    return true;
                }

                return false;
            }

            /*
             * Session state is in memory, while the finished game is persisted separately.
             * Give that durable record time to become visible before abandoning the session
             * reference; otherwise a transient persistence delay permanently loses the result.
             */
            const missingSessionId = match.sessionId;
            const recoveredGame = await this.gameHistoryRepository.getFinishedGameBySessionId(missingSessionId)
                ?? (match.gameIds.length > 0
                    ? await this.gameHistoryRepository.getFinishedGame(match.gameIds[match.gameIds.length - 1])
                    : null);
            if (recoveredGame?.gameResult?.winningPlayerId) {
                const winnerProfileId = recoveredGame.players.find((player) => player.playerId === recoveredGame.gameResult?.winningPlayerId)?.profileId ?? null;
                if (winnerProfileId) {
                    const appliedGame = this.applyFinishedGameToMatch(tournament, match, recoveredGame.id, winnerProfileId);
                    if (appliedGame) {
                        this.missingSessionFirstSeenAt.delete(missingSessionId);
                        return true;
                    }
                }
            }

            const now = Date.now();
            const firstSeenAt = this.missingSessionFirstSeenAt.get(missingSessionId);
            if (firstSeenAt === undefined) {
                this.missingSessionFirstSeenAt.set(missingSessionId, now);
                return false;
            }
            if (now - firstSeenAt < kMissingSessionRecoveryGraceMs) {
                return false;
            }

            this.missingSessionFirstSeenAt.delete(missingSessionId);
            match.sessionId = null;
            match.state = `ready`;
            match.startedAt = null;
            return true;
        }

        if (match.state !== `ready`) {
            return false;
        }

        const [leftSlot, rightSlot] = match.slots;
        if (!leftSlot.profileId || !rightSlot.profileId) {
            return false;
        }

        try {
            const matchStartedAt = Date.now();
            const response = this.sessionManager.createSession({
                client: kTournamentSystemClient,
                lobbyOptions: {
                    visibility: `private`,
                    timeControl: { ...tournament.timeControl },
                    rated: false,
                    firstPlayer: `host`,
                },
                reservedPlayerProfileIds: this.getReservedSeatOrder(match),
                tournament: this.toSessionTournamentInfo(tournament, match, matchStartedAt),
            } satisfies CreateSessionParams);

            match.sessionId = response.sessionId;
            match.state = `in-progress`;
            match.startedAt = matchStartedAt;
            this.notifyMatchReady(tournament, match);
            return true;
        } catch (error: unknown) {
            if (error instanceof SessionError) {
                return false;
            }

            throw error;
        }
    }

    private getReservedSeatOrder(match: TournamentMatch): string[] {
        const [leftSlot, rightSlot] = match.slots;
        const shouldSwapSeats = match.currentGameNumber % 2 === 0;
        const orderedSlots = shouldSwapSeats ? [rightSlot, leftSlot] : [leftSlot, rightSlot];
        return orderedSlots.flatMap((slot) => slot.profileId ? [slot.profileId] : []);
    }

    private applyFinishedGameToMatch(
        tournament: TournamentRecord,
        match: TournamentMatch,
        gameId: string,
        winnerProfileId: string,
    ): boolean {
        if (match.gameIds.includes(gameId)) {
            return false;
        }
        if (match.sessionId) {
            this.cancelClaimWin(match.id, match.sessionId);
        }
        match.gameIds.push(gameId);

        const winnerSlotIndex = match.slots.findIndex((slot) => slot.profileId === winnerProfileId);
        if (winnerSlotIndex === -1) {
            throw new SessionError(`Tournament match winner did not belong to the recorded player slots.`);
        }

        if (winnerSlotIndex === 0) {
            match.leftWins += 1;
        } else {
            match.rightWins += 1;
        }

        match.currentGameNumber = match.gameIds.length + 1;
        match.sessionId = null;
        if (match.leftWins >= getWinsRequired(match.bestOf) || match.rightWins >= getWinsRequired(match.bestOf)) {
            this.completeMatchSet(tournament, match, winnerProfileId, `played`);
        } else {
            match.state = `ready`;
            match.startedAt = null;
        }
        return true;
    }

    /**
     * Forfeit all pending/ready/in-progress matches for a player who has already
     * been marked as dropped, reconciling until no unresolved match references them.
     * Matches where the opponent is still TBD become byes in hydrateMatchSlotsFromSources,
     * because the participant is no longer active.
     */
    private async forfeitAllMatchesForPlayer(tournament: TournamentRecord, profileId: string): Promise<void> {
        let changed = true;
        while (changed) {
            changed = false;
            for (const match of tournament.matches) {
                if ((match.state === `pending` || match.state === `ready` || match.state === `in-progress`) && matchContainsProfileId(match, profileId)) {
                    const opponentSlot = match.slots.find((s) => s.profileId && s.profileId !== profileId && !s.isBye);
                    if (opponentSlot?.profileId) {
                        this.completeMatchSet(tournament, match, opponentSlot.profileId, `walkover`);
                        changed = true;
                    }
                }
            }
            if (changed) {
                await this.reconcileAndSaveTournamentRecord(tournament);
            }
        }
    }

    /**
     * Neither player gets the win. In brackets both players are out of the tournament, so they are
     * dropped and the match feeds byes onwards; in swiss both simply take a loss.
     */
    private completeDoubleForfeit(tournament: TournamentRecord, match: TournamentMatch, dropReason: TournamentDropReason) {
        const sessionId = match.sessionId;
        match.winnerProfileId = null;
        match.loserProfileId = null;
        match.resultType = `double-forfeit`;
        match.state = `completed`;
        match.resolvedAt = Date.now();
        match.sessionId = null;
        if (sessionId) {
            this.closeMatchSession(sessionId, { kind: `resolved`, resultType: `double-forfeit`, winnerProfileId: null });
        }

        if (tournament.format === `swiss`) {
            return;
        }

        for (const slot of match.slots) {
            const participant = getParticipantSnapshot(tournament, slot.profileId);
            if (participant && isActiveParticipant(participant)) {
                participant.status = `dropped`;
                participant.removedAt = Date.now();
                participant.dropReason = dropReason;
            }
        }
    }

    /**
     * Resolves a match that can never be played because both of its sources produced a bye,
     * e.g. a losers-bracket match fed by two first-round byes. The empty result propagates
     * as a bye to whichever matches it feeds.
     */
    private completeEmptyMatch(match: TournamentMatch) {
        match.winnerProfileId = null;
        match.loserProfileId = null;
        match.resultType = `bye`;
        match.state = `completed`;
        match.resolvedAt = Date.now();
        match.sessionId = null;
    }

    /**
     * @param doubleForfeitDropReason recorded on bracket players removed by a double forfeit
     *   (a `null` winner): `no-shows` when nobody joined, `forfeited` when an organizer decided it.
     */
    private completeMatchSet(
        tournament: TournamentRecord,
        match: TournamentMatch,
        winnerProfileId: string | null,
        resultType: TournamentMatch[`resultType`],
        doubleForfeitDropReason: TournamentDropReason = `no-shows`,
    ) {
        if (winnerProfileId === null) {
            this.completeDoubleForfeit(tournament, match, doubleForfeitDropReason);
            return;
        }

        const winnerSlot = match.slots.find((slot) => slot.profileId === winnerProfileId && !slot.isBye) ?? null;
        if (!winnerSlot) {
            throw new SessionError(`Tournament match winner did not belong to the recorded player slots.`);
        }

        const loserSlot = match.slots.find((slot) => slot.profileId !== winnerProfileId && !slot.isBye) ?? null;
        const sessionId = match.sessionId;
        match.winnerProfileId = winnerProfileId;
        match.loserProfileId = loserSlot?.profileId ?? null;
        match.resultType = resultType;
        match.state = `completed`;
        match.resolvedAt = Date.now();
        match.sessionId = null;

        if (sessionId && resultType !== `played`) {
            this.closeMatchSession(sessionId, { kind: `resolved`, resultType: resultType ?? `walkover`, winnerProfileId });
        }

        if (match.bracket === `grand-final` && tournament.seriesSettings.grandFinalResetEnabled) {
            const winnersSlot = match.slots.find((slot) => slot.source?.type === `winner` && slot.source.matchId.includes(`winners`));
            const losersSlot = match.slots.find((slot) => slot.source?.type === `winner` && slot.source.matchId.includes(`losers`));
            const winnerBracketChampion = winnersSlot?.profileId ?? match.slots[0].profileId;
            const loserBracketChampion = losersSlot?.profileId ?? match.slots[1].profileId;
            const resetAlreadyExists = tournament.matches.some((entry) => entry.bracket === `grand-final-reset`);
            if (
                winnerBracketChampion
                && loserBracketChampion
                && winnerProfileId === loserBracketChampion
                && !resetAlreadyExists
            ) {
                tournament.matches.push({
                    id: `match-grand-final-reset-1-1`,
                    bracket: `grand-final-reset`,
                    round: 1,
                    order: 1,
                    state: `pending`,
                    bestOf: tournament.seriesSettings.grandFinalBestOf,
                    slots: match.slots.map((slot) => ({
                        ...slot,
                        source: null,
                    })) as [TournamentMatchSlot, TournamentMatchSlot],
                    leftWins: 0,
                    rightWins: 0,
                    gameIds: [],
                    sessionId: null,
                    winnerProfileId: null,
                    loserProfileId: null,
                    resultType: null,
                    currentGameNumber: 1,
                    startedAt: null,
                    resolvedAt: null,
                    advanceWinnerTo: null,
                    advanceLoserTo: null,
                });
            }
        }
    }

    private ensureDoubleEliminationTournamentCompletion(tournament: TournamentRecord): boolean {
        if (tournament.status !== `live`) {
            return false;
        }

        const grandFinalReset = tournament.matches.find((match) => match.bracket === `grand-final-reset`) ?? null;
        if (grandFinalReset?.state === `completed`) {
            tournament.status = `completed`;
            tournament.completedAt = Date.now();
            tournament.updatedAt = Date.now();
            tournament.finalStandings = calculateTournamentStandings(tournament);
            tournament.activity.unshift(createTournamentActivity(
                null,
                `tournament-completed`,
                describeTournamentWinner(
                    tournament,
                    grandFinalReset.winnerProfileId ?? tournament.matches.find((match) => match.bracket === `grand-final`)?.winnerProfileId ?? null,
                ),
            ));
            return true;
        }

        const grandFinal = tournament.matches.find((match) => match.bracket === `grand-final`) ?? null;
        if (grandFinal?.state !== `completed`) {
            return false;
        }

        // completeMatchSet creates the reset when one is needed; if it exists it has to be played first.
        if (grandFinalReset) {
            return false;
        }

        tournament.status = `completed`;
        tournament.completedAt = Date.now();
        tournament.updatedAt = Date.now();
        tournament.finalStandings = calculateTournamentStandings(tournament);
        tournament.activity.unshift(createTournamentActivity(
            null,
            `tournament-completed`,
            describeTournamentWinner(tournament, grandFinal.winnerProfileId),
        ));
        return true;
    }

    private ensureSwissTournamentCompletion(tournament: TournamentRecord): boolean {
        if (tournament.status !== `live` || tournament.format !== `swiss`) {
            return false;
        }

        const totalRounds = tournament.swissRoundCount ?? 0;
        const swissMatches = tournament.matches.filter((match) => match.bracket === `swiss`);
        const highestRound = Math.max(0, ...swissMatches.map((match) => match.round));
        const allMatchesCompleted = swissMatches.length > 0 && swissMatches.every((match) => match.state === `completed`);
        if (!allMatchesCompleted) {
            return false;
        }

        const activeParticipants = tournament.participants.filter((participant) => isActiveParticipant(participant) && participant.checkedInAt !== null);
        if (highestRound < totalRounds && activeParticipants.length >= 2) {
            return false;
        }

        const standings = getTournamentStandings(tournament);
        const winner = standings[0] ?? null;
        tournament.status = `completed`;
        tournament.completedAt = Date.now();
        tournament.updatedAt = Date.now();
        tournament.finalStandings = calculateTournamentStandings(tournament);
        tournament.activity.unshift(createTournamentActivity(
            null,
            `tournament-completed`,
            `${winner?.displayName ?? `A player`} won the tournament.`,
        ));
        return true;
    }

    private refreshParticipantStatuses(tournament: TournamentRecord): boolean {
        if (tournament.format === `swiss`) {
            return this.refreshSwissParticipantStatuses(tournament);
        }

        if (tournament.format === `single-elimination`) {
            return this.refreshSingleEliminationParticipantStatuses(tournament);
        }

        return this.refreshDoubleEliminationParticipantStatuses(tournament);
    }

    private refreshSwissParticipantStatuses(tournament: TournamentRecord): boolean {
        let changed = false;
        for (const participant of tournament.participants) {
            if (participant.status === `removed` || participant.status === `dropped`) {
                continue;
            }

            const nextStatus = participant.checkedInAt === null
                ? participant.status
                : tournament.status === `completed`
                    ? `completed`
                    : `checked-in`;
            if (participant.status !== nextStatus) {
                participant.status = nextStatus;
                changed = true;
            }

            if (participant.status === `completed`) {
                participant.eliminatedAt = null;
            }
        }

        return changed;
    }

    private refreshSingleEliminationParticipantStatuses(tournament: TournamentRecord): boolean {
        let changed = false;
        const lossesByProfileId = new Map<string, number>();
        const activeMatchProfileIds = new Set<string>();

        for (const match of tournament.matches) {
            if (match.loserProfileId) {
                lossesByProfileId.set(match.loserProfileId, (lossesByProfileId.get(match.loserProfileId) ?? 0) + 1);
            }

            if (match.state === `completed`) {
                continue;
            }

            for (const slot of match.slots) {
                if (slot.profileId && !slot.isBye) {
                    activeMatchProfileIds.add(slot.profileId);
                }
            }
        }

        const winnersMatches = tournament.matches.filter((match) => match.bracket === `winners`);
        const finalRound = winnersMatches.reduce((max, match) => Math.max(max, match.round), 0);
        const finalMatch = winnersMatches.find((match) => match.round === finalRound && match.state === `completed`) ?? null;
        const winnerProfileId = tournament.status === `completed`
            ? finalMatch?.winnerProfileId ?? null
            : null;

        for (const participant of tournament.participants) {
            if (participant.status === `removed` || participant.status === `dropped`) {
                continue;
            }

            let nextStatus = participant.status;
            let nextEliminatedAt = participant.eliminatedAt;

            if (winnerProfileId && participant.profileId === winnerProfileId) {
                nextStatus = `completed`;
                nextEliminatedAt = null;
            } else if (activeMatchProfileIds.has(participant.profileId)) {
                if (participant.checkedInAt) {
                    nextStatus = `checked-in`;
                    nextEliminatedAt = null;
                }
            } else {
                const losses = lossesByProfileId.get(participant.profileId) ?? 0;
                if (losses >= 1 || (tournament.status === `completed` && participant.profileId !== winnerProfileId)) {
                    nextStatus = `eliminated`;
                    nextEliminatedAt = nextEliminatedAt ?? Date.now();
                } else if (participant.checkedInAt) {
                    nextStatus = `checked-in`;
                    nextEliminatedAt = null;
                }
            }

            if (participant.status !== nextStatus || participant.eliminatedAt !== nextEliminatedAt) {
                participant.status = nextStatus;
                participant.eliminatedAt = nextEliminatedAt;
                changed = true;
            }
        }

        return changed;
    }

    private refreshDoubleEliminationParticipantStatuses(tournament: TournamentRecord): boolean {
        let changed = false;
        const lossesByProfileId = new Map<string, number>();
        for (const match of tournament.matches) {
            if (!match.loserProfileId) {
                continue;
            }

            lossesByProfileId.set(match.loserProfileId, (lossesByProfileId.get(match.loserProfileId) ?? 0) + 1);
        }

        const winnerProfileId = tournament.status === `completed`
            ? (tournament.matches.find((match) => match.bracket === `grand-final-reset` && match.state === `completed`)?.winnerProfileId
                ?? tournament.matches.find((match) => match.bracket === `grand-final` && match.state === `completed`)?.winnerProfileId
                ?? null)
            : null;

        for (const participant of tournament.participants) {
            if (participant.status === `removed` || participant.status === `dropped`) {
                continue;
            }

            let nextStatus = participant.status;
            let nextEliminatedAt = participant.eliminatedAt;

            if (winnerProfileId && participant.profileId === winnerProfileId) {
                nextStatus = `completed`;
                nextEliminatedAt = null;
            } else {
                const losses = lossesByProfileId.get(participant.profileId) ?? 0;
                if (losses >= 2 || (tournament.status === `completed` && participant.profileId !== winnerProfileId)) {
                    nextStatus = `eliminated`;
                    nextEliminatedAt = nextEliminatedAt ?? Date.now();
                } else if (participant.checkedInAt) {
                    nextStatus = `checked-in`;
                    nextEliminatedAt = null;
                }
            }

            if (participant.status !== nextStatus || participant.eliminatedAt !== nextEliminatedAt) {
                participant.status = nextStatus;
                participant.eliminatedAt = nextEliminatedAt;
                changed = true;
            }
        }

        return changed;
    }

    /**
     * Hands every match position of a player who has not played yet to their replacement.
     * Byes they received carry over, and lobbies nobody has played in are recreated for the new player.
     */
    private replaceProfileInMatches(
        tournament: TournamentRecord,
        oldProfileId: string,
        nextProfileId: string,
        nextDisplayName: string,
        nextImage: string | null,
    ) {
        for (const match of tournament.matches) {
            if (!matchContainsProfileId(match, oldProfileId)) {
                continue;
            }

            for (const slot of match.slots) {
                if (slot.profileId !== oldProfileId) {
                    continue;
                }

                slot.profileId = nextProfileId;
                slot.displayName = nextDisplayName;
                slot.image = nextImage;
                slot.isBye = false;
            }

            if (match.state === `completed`) {
                if (match.winnerProfileId === oldProfileId) {
                    match.winnerProfileId = nextProfileId;
                }
                continue;
            }

            if (match.sessionId) {
                this.closeMatchSession(match.sessionId, { kind: `restarted` });
            }
            this.cancelClaimWin(match.id);
            this.invalidatePendingExtensions(tournament, match);
            match.sessionId = null;
            match.startedAt = null;
            match.state = `pending`;
        }
    }

    private hasPlayedInTournament(tournament: TournamentRecord, profileId: string): boolean {
        return tournament.matches.some((match) => {
            if (!matchContainsProfileId(match, profileId)) {
                return false;
            }

            if (match.gameIds.length > 0) {
                return true;
            }

            if (match.state === `completed`) {
                return match.resultType !== `bye`;
            }

            return match.sessionId !== null && this.hasSessionGameStarted(match.sessionId);
        });
    }

    private assertParticipantEditable(tournament: TournamentRecord, profileId: string) {
        if (this.hasPlayedInTournament(tournament, profileId)) {
            throw new SessionError(`This player can no longer be replaced because they have already played in this tournament.`);
        }
    }

    private resolveProfileIdFromFinishedSession(session: SessionInfo, winningParticipantId: string | null): string | null {
        if (!winningParticipantId) {
            return null;
        }

        return session.players.find((player) => player.id === winningParticipantId)?.profileId ?? null;
    }

    private toSessionTournamentInfo(tournament: TournamentRecord, match: TournamentMatch, matchStartedAt = match.startedAt ?? Date.now()): SessionTournamentInfo {
        const timeoutMs = tournament.matchJoinTimeoutMinutes * 60_000;
        const matchJoinTimeoutInMs = timeoutMs > 0
            ? Math.max(0, matchStartedAt + timeoutMs - Date.now())
            : null;
        return {
            tournamentId: tournament.id,
            tournamentName: tournament.name,
            matchId: match.id,
            bracket: match.bracket,
            round: match.round,
            order: match.order,
            bestOf: match.bestOf,
            currentGameNumber: match.currentGameNumber,
            leftWins: match.leftWins,
            rightWins: match.rightWins,
            matchJoinTimeoutMs: timeoutMs,
            matchExtensionMs: getMatchExtensionMinutes(tournament) * 60_000,
            pendingExtension: hasPendingExtensionForMatchGame(tournament, match.id, match.currentGameNumber),
            matchJoinTimeoutInMs,
            matchJoinDeadlineAt: timeoutMs > 0 ? matchStartedAt + timeoutMs : null,
            matchOutcome: null,
            autoClaimWin: timeoutMs > 0 && tournament.noShowHandling === `automatic`,
            leftDisplayName: match.slots[0].displayName,
            rightDisplayName: match.slots[1].displayName,
            leftProfileId: match.slots[0].profileId,
            rightProfileId: match.slots[1].profileId,
        };
    }

    private syncSessionTournamentInfo(tournament: TournamentRecord, match: TournamentMatch): void {
        if (!match.sessionId) {
            return;
        }

        this.sessionManager.updateSessionTournamentInfo(match.sessionId, this.toSessionTournamentInfo(tournament, match));
        const sessionInfo = this.sessionManager.getSessionInfo(match.sessionId);
        if (sessionInfo) {
            this.emitSessionUpdated({
                sessionId: match.sessionId as SessionInfo[`id`],
                session: { tournament: sessionInfo.tournament },
            });
        }
    }

    private closeMatchSession(sessionId: string, outcome: TournamentMatchOutcome): void {
        this.sessionManager.closeTournamentMatchSession(sessionId, outcome);
    }

    private notifyMatchReady(tournament: TournamentRecord, match: TournamentMatch) {
        for (const slot of match.slots) {
            if (!slot.profileId) {
                continue;
            }

            const opponent = match.slots.find((entry) => entry.profileId !== slot.profileId && !entry.isBye) ?? null;
            this.emitTournamentNotification(slot.profileId, {
                tournamentId: tournament.id,
                sessionId: match.sessionId,
                kind: `match-ready`,
                message: opponent
                    ? `Your ${tournament.name} match against ${opponent.displayName} is ready.`
                    : `Your ${tournament.name} match is ready.`,
            });
        }
    }

    private emitTournamentUpdated(event: TournamentUpdatedEvent): void {
        this.eventHandlers.tournamentUpdated?.(event);
    }

    private emitTournamentNotification(profileId: string, event: TournamentNotificationEvent): void {
        this.eventHandlers.tournamentNotification?.(profileId, event);
    }

    private emitSessionUpdated(event: SessionUpdatedEvent): void {
        this.eventHandlers.sessionUpdated?.(event);
    }

    private emitSessionClaimWin(event: SessionClaimWinEvent): void {
        this.eventHandlers.sessionClaimWin?.(event);
    }

    private async requireTournament(tournamentId: string): Promise<TournamentRecord> {
        const tournament = await this.tournamentRepository.getTournament(tournamentId);
        if (!tournament) {
            throw new SessionError(`Tournament not found.`);
        }

        return cloneTournament(tournament);
    }

    private assertCanManageTournament(user: AccountUserProfile, tournament: TournamentRecord) {
        if (!canManageTournament(user, tournament)) {
            throw new SessionError(`You do not have permission to manage this tournament.`);
        }
    }

    async addToAccessList(tournamentId: string, user: AccountUserProfile, list: `whitelist` | `blacklist`, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);

            if (tournament[list].some((e) => e.profileId === profileId)) {
                throw new SessionError(`This user is already on the ${list}.`);
            }

            const profile = await this.authRepository.getUserProfileById(profileId);
            if (!profile) throw new SessionError(`User not found.`);

            tournament[list].push({ profileId, displayName: profile.username });
            tournament.updatedAt = Date.now();
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async bulkAddToAccessList(
        tournamentId: string,
        user: AccountUserProfile,
        list: `whitelist` | `blacklist`,
        names: string[],
    ): Promise<{ matched: string[]; unmatched: string[] }> {
        const uniqueNames = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
        if (uniqueNames.length === 0) return { matched: [], unmatched: [] };

        const profilesByName = await this.authRepository.getUserProfilesByNames(uniqueNames);

        const matched: string[] = [];
        const unmatched: string[] = [];
        const toAdd: { profileId: string; displayName: string }[] = [];

        for (const name of uniqueNames) {
            const profile = profilesByName.get(name.toLowerCase());
            if (profile) {
                matched.push(profile.username);
                toAdd.push({ profileId: profile.id, displayName: profile.username });
            } else {
                unmatched.push(name);
            }
        }

        if (toAdd.length > 0) {
            const tournament = await this.withTournamentLock(tournamentId, async () => {
                const tournament = await this.requireTournament(tournamentId);
                this.assertCanManageTournament(user, tournament);

                const existing = new Set(tournament[list].map((e) => e.profileId));
                for (const entry of toAdd) {
                    if (!existing.has(entry.profileId)) {
                        tournament[list].push(entry);
                        existing.add(entry.profileId);
                    }
                }

                tournament.updatedAt = Date.now();
                await this.tournamentRepository.saveTournament(tournament);
                return tournament;
            });

            this.broadcastTournamentUpdate(tournament);
        }

        return { matched, unmatched };
    }

    async removeFromAccessList(tournamentId: string, user: AccountUserProfile, list: `whitelist` | `blacklist`, profileId: string): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);

            tournament[list] = tournament[list].filter((e) => e.profileId !== profileId);
            tournament.updatedAt = Date.now();
            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    private async resolveAccessEntries(profileIds: string[]): Promise<TournamentRecord[`whitelist`]> {
        if (profileIds.length === 0) return [];
        const profiles = await this.authRepository.getUserProfilesByIds(profileIds);
        return profileIds
            .filter((id) => profiles.has(id))
            .map((id) => ({ profileId: id, displayName: profiles.get(id)!.username }));
    }

    private async computePlayerStats(userId: string): Promise<TournamentPlayerStats> {
        const [completedTournaments, createdCount] = await Promise.all([
            this.tournamentRepository.getCompletedTournamentsForPlayer(userId),
            this.tournamentRepository.countTournamentsCreatedByUser(userId),
        ]);

        let matchesWon = 0;
        let matchesLost = 0;
        let bestPlacement: TournamentPlayerStats[`bestPlacement`] = null;

        for (const tournament of completedTournaments) {
            for (const match of tournament.matches) {
                if (match.state !== `completed` || !match.winnerProfileId) continue;
                if (!match.slots.some((s) => s.profileId === userId)) continue;
                if (match.winnerProfileId === userId) matchesWon += 1;
                else matchesLost += 1;
            }

            const rank = this.getPlayerFinalRank(tournament, userId);
            if (rank !== null && (bestPlacement === null || rank < bestPlacement.rank)) {
                bestPlacement = { rank, tournamentName: tournament.name };
            }
        }

        const totalMatches = matchesWon + matchesLost;
        return {
            tournamentsPlayed: completedTournaments.length,
            matchesWon,
            matchesLost,
            winRate: totalMatches > 0 ? Math.round((matchesWon / totalMatches) * 100) : 0,
            bestPlacement,
            tournamentsCreated: createdCount,
        };
    }

    private getPlayerFinalRank(tournament: TournamentRecord, userId: string): number | null {
        return getTournamentStandings(tournament).find((standing) => standing.profileId === userId)?.rank ?? null;
    }

    private computeUpcomingMatches(activeRecords: TournamentRecord[], userId: string): TournamentUpcomingMatch[] {
        const result: TournamentUpcomingMatch[] = [];
        for (const t of activeRecords) {
            const nextMatch = getNextMatchForUser(t, userId);
            if (!nextMatch) continue;
            const match = t.matches.find((m) => m.id === nextMatch.matchId);
            result.push({
                tournamentId: t.id,
                tournamentName: t.name,
                matchId: nextMatch.matchId,
                matchState: match?.state ?? `ready`,
                bracket: nextMatch.bracket,
                round: nextMatch.round,
                order: nextMatch.order,
                bestOf: nextMatch.bestOf,
                sessionId: nextMatch.sessionId,
                opponentDisplayName: nextMatch.opponentDisplayName,
                leftWins: nextMatch.leftWins,
                rightWins: nextMatch.rightWins,
            });
        }
        return result;
    }

    private broadcastTournamentUpdate(tournament: TournamentRecord) {
        this.emitTournamentUpdated({
            tournamentId: tournament.id,
            updatedAt: tournament.updatedAt,
        });
    }

    private getTournamentMutex(tournamentId: string): Mutex {
        const existingMutex = this.tournamentLocks.get(tournamentId);
        if (existingMutex) {
            return existingMutex;
        }

        const mutex = new Mutex();
        this.tournamentLocks.set(tournamentId, mutex);
        return mutex;
    }

    private async withTournamentLock<T>(tournamentId: string, callback: () => Promise<T>): Promise<T> {
        const mutex = this.getTournamentMutex(tournamentId);
        return await mutex.runExclusive(callback);
    }

    /* ── Timeout / Extension ──────────────────────────── */

    private checkMatchTimeouts(tournament: TournamentRecord): boolean {
        if (tournament.matchJoinTimeoutMinutes === 0) {
            return false;
        }

        const now = Date.now();
        const timeoutMs = tournament.matchJoinTimeoutMinutes * 60_000;
        const extensionMs = getMatchExtensionMinutes(tournament) * 60_000;
        let changed = this.expireStalePendingExtensions(tournament, now);

        for (const match of tournament.matches) {
            if (match.state !== `in-progress` || !match.startedAt || !match.sessionId) {
                continue;
            }

            const elapsed = now - match.startedAt;
            if (elapsed < timeoutMs) {
                continue;
            }

            const session = this.sessionManager.getSessionInfo(match.sessionId);
            if (!session) {
                continue;
            }

            // Join timeouts only apply while the lobby waits for players; a running game has its own clock.
            if (session.state.status !== `lobby`) {
                if (this.getActiveClaimWinForMatch(match)) {
                    this.cancelClaimWin(match.id, match.sessionId);
                }
                continue;
            }

            // Check if both players have actually connected
            const connectedPlayerCount = session.players.filter((p) => p.connection.status === `connected`).length;
            if (connectedPlayerCount >= 2) {
                // Cancel any active claim — opponent joined
                if (this.getActiveClaimWinForMatch(match)) {
                    this.cancelClaimWin(match.id, match.sessionId);
                    tournament.activity.unshift(createTournamentActivity(
                        null,
                        `claim-win-cancelled`,
                        `Win claim cancelled for match ${match.order} — both players connected.`,
                    ));
                    changed = true;
                }

                continue;
            }

            if (tournament.noShowHandling === `automatic` && !hasPendingExtensionForMatchGame(tournament, match.id, match.currentGameNumber)) {
                const outcome = this.resolveNoShowAutomatically(tournament, match, session, now);
                changed = outcome !== null || changed;
                if (outcome === `forfeited`) {
                    continue;
                }
            }

            // Already sent a warning for this match since the current timeout window started?
            // Use the latest approved extension's resolvedAt as the window floor so that
            // a pre-extension warning doesn't suppress a re-notification after extension expires.
            const latestApprovedExtension = tournament.extensionRequests
                .filter((r) => isExtensionForMatchGame(r, match.id, match.currentGameNumber) && r.status === `approved` && r.resolvedAt !== null)
                .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))[0] ?? null;
            const warnWindowStart = latestApprovedExtension?.resolvedAt
                ? Math.max(match.startedAt!, latestApprovedExtension.resolvedAt)
                : match.startedAt!;

            const timeoutWarningMessage = `${describeTournamentMatch(match)} timed out — waiting for player(s) to join.`;
            const alreadyWarned = tournament.activity.some((activity) =>
                activity.type === `timeout-warning`
                && activity.message === timeoutWarningMessage
                && activity.timestamp >= warnWindowStart);
            if (alreadyWarned) {
                continue;
            }

            // Check if there's still an active (non-expired) extension for this match
            const hasActiveExtension = tournament.extensionRequests.some((r) =>
                isExtensionForMatchGame(r, match.id, match.currentGameNumber)
                && (r.status === `approved` && now - r.resolvedAt! < extensionMs));
            if (hasActiveExtension) {
                continue;
            }

            // Notify missing player(s) and organizer
            const missingSlots = match.slots.filter((slot) => {
                if (!slot.profileId || slot.isBye) return false;
                return !session.players.some((p) => p.profileId === slot.profileId && p.connection.status === `connected`);
            });

            for (const slot of missingSlots) {
                if (slot.profileId) {
                    this.emitTournamentNotification(slot.profileId, {
                        tournamentId: tournament.id,
                        sessionId: match.sessionId,
                        kind: `timeout-warning`,
                        message: `Your match in ${tournament.name} is waiting for you. Join now or request an extension.`,
                    } satisfies TournamentNotificationEvent);
                }
            }

            tournament.activity.unshift(createTournamentActivity(
                null, 
                `timeout-warning`,
                timeoutWarningMessage,
            ));
            changed = true;
        }

        return changed;
    }

    /**
     * Automatic no-show handling once the join timer ran out: a waiting player gets the usual win
     * claim countdown without having to click; if nobody joined at all, both forfeit after the
     * same grace period.
     */
    private resolveNoShowAutomatically(tournament: TournamentRecord, match: TournamentMatch, session: SessionInfo, now: number): `claim-started` | `forfeited` | null {
        const noShowKey = `${match.sessionId}:${match.currentGameNumber}`;
        const connectedProfileIds = session.players
            .filter((player) => player.connection.status === `connected`)
            .map((player) => player.profileId)
            .filter((profileId): profileId is string => profileId !== null && matchContainsProfileId(match, profileId));

        if (connectedProfileIds.length === 1) {
            this.emptyMatchFirstSeenAt.delete(noShowKey);
            if (this.getActiveClaimWinForMatch(match)) {
                return null;
            }

            this.startClaimWin(tournament, match, connectedProfileIds[0]!, null);
            return `claim-started`;
        }

        const firstSeenAt = this.emptyMatchFirstSeenAt.get(noShowKey);
        if (firstSeenAt === undefined) {
            this.emptyMatchFirstSeenAt.set(noShowKey, now);
            return null;
        }

        if (now - firstSeenAt < kClaimWinCountdownMs) {
            return null;
        }

        this.emptyMatchFirstSeenAt.delete(noShowKey);
        this.completeMatchSet(tournament, match, null, `double-forfeit`);
        tournament.activity.unshift(createTournamentActivity(
            null,
            `match-double-forfeit`,
            `Neither player joined ${describeTournamentMatch(match)} in time, so both forfeit.`,
        ));
        for (const slot of match.slots) {
            if (slot.profileId) {
                this.emitTournamentNotification(slot.profileId, {
                    tournamentId: tournament.id,
                    kind: `claim-win-awarded`,
                    message: `You forfeited your match in ${tournament.name} because neither player joined in time.`,
                } satisfies TournamentNotificationEvent);
            }
        }

        return `forfeited`;
    }

    /** Withdraws players who have forfeited as many matches as the tournament allows. */
    private applyNoShowDrops(tournament: TournamentRecord): boolean {
        if (tournament.noShowDropAfter <= 0 || tournament.status !== `live`) {
            return false;
        }

        let changed = false;
        for (const participant of tournament.participants) {
            if (participant.status !== `checked-in`) {
                continue;
            }

            // Results an organizer corrected afterwards are decisions, not missed matches.
            const forfeits = tournament.matches.filter((match) => match.state === `completed` && !match.resultCorrected && (
                (match.resultType === `walkover` && match.loserProfileId === participant.profileId)
                || (match.resultType === `double-forfeit` && matchContainsProfileId(match, participant.profileId))
            )).length;
            if (forfeits < tournament.noShowDropAfter) {
                continue;
            }

            participant.status = `dropped`;
            participant.removedAt = Date.now();
            participant.dropReason = `no-shows`;
            for (const match of tournament.matches) {
                if (match.state === `completed` || !matchContainsProfileId(match, participant.profileId)) {
                    continue;
                }

                const opponent = match.slots.find((slot) => slot.profileId && slot.profileId !== participant.profileId && !slot.isBye);
                if (opponent?.profileId) {
                    this.completeMatchSet(tournament, match, opponent.profileId, `walkover`);
                }
            }

            tournament.activity.unshift(createTournamentActivity(
                null,
                `participant-dropped-no-shows`,
                `${participant.displayName} was withdrawn after forfeiting ${forfeits} match${forfeits === 1 ? `` : `es`}.`,
            ));
            this.emitTournamentNotification(participant.profileId, {
                tournamentId: tournament.id,
                kind: `participant-replaced`,
                message: `You were withdrawn from ${tournament.name} after forfeiting ${forfeits} match${forfeits === 1 ? `` : `es`}.`,
            } satisfies TournamentNotificationEvent);
            changed = true;
        }

        return changed;
    }

    private denyPendingExtension(
        tournament: TournamentRecord,
        extension: TournamentExtensionRequest,
        now: number,
        activityType: string,
        activityMessage: string,
        notificationMessage: string,
    ): boolean {
        if (extension.status !== `pending`) {
            return false;
        }

        extension.status = `denied`;
        extension.resolvedByProfileId = null;
        extension.resolvedAt = now;
        tournament.activity.unshift(createTournamentActivity(
            null,
            activityType,
            activityMessage,
        ));
        this.emitTournamentNotification(extension.requestedByProfileId, {
            tournamentId: tournament.id,
            kind: `extension-resolved`,
            message: notificationMessage,
        } satisfies TournamentNotificationEvent);

        const match = tournament.matches.find((entry) => entry.id === extension.matchId) ?? null;
        if (match?.sessionId && getExtensionGameNumber(extension) === match.currentGameNumber) {
            this.syncSessionTournamentInfo(tournament, match);
        }

        return true;
    }

    private expireStalePendingExtensions(
        tournament: TournamentRecord,
        now: number,
        matchId?: string,
    ): boolean {
        const extensionMs = getMatchExtensionMinutes(tournament) * 60_000;
        let changed = false;

        for (const extension of tournament.extensionRequests) {
            if (extension.status !== `pending`) {
                continue;
            }

            if (matchId && extension.matchId !== matchId) {
                continue;
            }

            if (now - extension.requestedAt < extensionMs) {
                continue;
            }

            changed = this.denyPendingExtension(
                tournament,
                extension,
                now,
                `extension-expired`,
                `Extension request from ${extension.requestedByDisplayName} expired without organizer action.`,
                `Your extension request in ${tournament.name} expired before an organizer responded.`,
            ) || changed;
        }

        return changed;
    }

    private getActiveClaimWinForMatch(match: TournamentMatch): ActiveClaimWin | null {
        const claim = this.activeClaimWins.get(match.id);
        if (!claim) {
            return null;
        }

        if (claim.sessionId !== match.sessionId || claim.gameNumber !== match.currentGameNumber) {
            this.cancelClaimWin(match.id, claim.sessionId);
            return null;
        }

        return claim;
    }

    getActiveClaimWin(matchId: string, sessionId?: string): MatchClaimWinState | null {
        const claim = this.activeClaimWins.get(matchId);
        if (!claim || (sessionId !== undefined && claim.sessionId !== sessionId)) {
            return null;
        }

        return {
            matchId: claim.matchId,
            gameNumber: claim.gameNumber,
            claimantProfileId: claim.claimantProfileId,
            startedAt: claim.startedAt,
            expiresInMs: Math.max(0, claim.expiresAt - Date.now()),
        };
    }

    async claimWin(tournamentId: string, matchId: string, user: AccountUserProfile): Promise<MatchClaimWinState> {
        return await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            if (tournament.matchJoinTimeoutMinutes === 0) {
                throw new SessionError(`Win claims are not available when there is no join timeout.`);
            }
            if (tournament.status !== `live`) {
                throw new SessionError(`Win claims are only available during live tournaments.`);
            }

            const match = getMatchById(tournament, matchId);
            if (match.state !== `in-progress` || !match.sessionId || !match.startedAt) {
                throw new SessionError(`This match is not eligible for a win claim.`);
            }

            if (!matchContainsProfileId(match, user.id)) {
                throw new SessionError(`You are not a participant in this match.`);
            }

            // Check the join timeout has actually expired
            const now = Date.now();
            const timeoutMs = tournament.matchJoinTimeoutMinutes * 60_000;
            const extensionMs = getMatchExtensionMinutes(tournament) * 60_000;
            const expiredPendingExtensions = this.expireStalePendingExtensions(tournament, now, matchId);
            if (expiredPendingExtensions) {
                tournament.updatedAt = now;
                await this.tournamentRepository.saveTournament(tournament);
                this.broadcastTournamentUpdate(tournament);
            }
            const hasActiveExtension = tournament.extensionRequests.some((r) =>
                isExtensionForMatchGame(r, matchId, match.currentGameNumber)
                && r.status === `approved`
                && now - r.resolvedAt! < extensionMs);
            const effectiveStartedAt = hasActiveExtension
                ? tournament.extensionRequests
                    .filter((r) => isExtensionForMatchGame(r, matchId, match.currentGameNumber) && r.status === `approved`)
                    .reduce((latest, r) => Math.max(latest, r.resolvedAt!), match.startedAt)
                : match.startedAt;

            if (now - effectiveStartedAt < timeoutMs) {
                throw new SessionError(`The join timeout has not expired yet.`);
            }

            // Check there's no pending extension blocking the claim
            const hasPendingExtension = tournament.extensionRequests.some((r) =>
                isExtensionForMatchGame(r, matchId, match.currentGameNumber) && r.status === `pending`);
            if (hasPendingExtension) {
                throw new SessionError(`A pending extension request is blocking this claim. Wait for the organizer to respond.`);
            }

            // Check the claimant is actually in the session
            const session = this.sessionManager.getSessionInfo(match.sessionId);
            if (!session) {
                throw new SessionError(`Session not found.`);
            }

            if (session.state.status !== `lobby`) {
                throw new SessionError(`The game has already started.`);
            }

            const claimantConnected = session.players.some((p) =>
                p.profileId === user.id && p.connection.status === `connected`);
            if (!claimantConnected) {
                throw new SessionError(`You must be in the session to claim a win.`);
            }

            // Check both players aren't already connected (game would start)
            const connectedCount = session.players.filter((p) => p.connection.status === `connected`).length;
            if (connectedCount >= 2) {
                throw new SessionError(`Both players are connected. The game should start momentarily.`);
            }

            // Check for existing claim on this match
            if (this.getActiveClaimWinForMatch(match)) {
                throw new SessionError(`A win claim is already active for this match.`);
            }

            const claimState = this.startClaimWin(tournament, match, user.id, user);
            tournament.updatedAt = Date.now();
            await this.tournamentRepository.saveTournament(tournament);
            this.broadcastTournamentUpdate(tournament);

            return claimState;
        });
    }

    /**
     * Starts the countdown after which the match is awarded to `claimantProfileId` unless the opponent
     * joins. `actor` is null when the tournament starts the claim on its own (automatic no-show handling).
     */
    private startClaimWin(
        tournament: TournamentRecord,
        match: TournamentMatch,
        claimantProfileId: string,
        actor: AccountUserProfile | null,
    ): MatchClaimWinState {
        const now = Date.now();
        const sessionId = match.sessionId!;
        const claimState: MatchClaimWinState = {
            matchId: match.id,
            gameNumber: match.currentGameNumber,
            claimantProfileId,
            startedAt: now,
            expiresInMs: kClaimWinCountdownMs,
        };

        const tournamentId = tournament.id;
        const matchId = match.id;
        const timer = setTimeout(() => {
            void this.resolveClaimWin(tournamentId, matchId);
        }, kClaimWinCountdownMs);

        this.activeClaimWins.set(matchId, {
            tournamentId,
            matchId,
            sessionId,
            gameNumber: match.currentGameNumber,
            claimantProfileId,
            startedAt: now,
            expiresAt: now + kClaimWinCountdownMs,
            timer,
        });

        // Broadcast to session
        this.emitSessionClaimWin({
            sessionId,
            state: claimState,
        } satisfies SessionClaimWinEvent);

        // Notify absent opponent
        const opponentSlot = match.slots.find((s) => s.profileId && s.profileId !== claimantProfileId && !s.isBye);
        if (opponentSlot?.profileId) {
            this.emitTournamentNotification(opponentSlot.profileId, {
                tournamentId: tournament.id,
                sessionId,
                kind: `claim-win-started`,
                message: `Your opponent is claiming a win in ${tournament.name}. Join within 30 seconds or forfeit the match.`,
            } satisfies TournamentNotificationEvent);
        }

        const claimantName = getParticipantSnapshot(tournament, claimantProfileId)?.displayName ?? `A player`;
        tournament.activity.unshift(createTournamentActivity(
            actor,
            `claim-win-started`,
            actor
                ? `${actor.username} initiated a win claim for match ${match.order} in round ${match.round}.`
                : `${describeTournamentMatch(match)}: the opponent of ${claimantName} did not join in time. The win is awarded in 30 seconds unless they join.`,
        ));

        return claimState;
    }

    private cancelClaimWin(matchId: string, sessionId?: string) {
        const claim = this.activeClaimWins.get(matchId);
        if (!claim) {
            return;
        }

        clearTimeout(claim.timer);
        this.activeClaimWins.delete(matchId);

        this.emitSessionClaimWin({
            sessionId: sessionId ?? claim.sessionId,
            state: null,
        } satisfies SessionClaimWinEvent);
    }

    private cancelActiveClaimsForTournament(tournament: TournamentRecord) {
        for (const match of tournament.matches) {
            if (!this.getActiveClaimWinForMatch(match)) {
                continue;
            }

            this.cancelClaimWin(match.id, match.sessionId ?? undefined);
        }
    }

    private cancelPendingExtensionsForTournament(tournament: TournamentRecord, now: number): boolean {
        let changed = false;

        for (const extension of tournament.extensionRequests) {
            changed = this.denyPendingExtension(
                tournament,
                extension,
                now,
                `extension-cancelled`,
                `Extension request from ${extension.requestedByDisplayName} was cancelled because the tournament was cancelled.`,
                `Your extension request in ${tournament.name} was cancelled because the tournament was cancelled.`,
            ) || changed;
        }

        return changed;
    }

    private clearTournamentSessions(tournament: TournamentRecord): void {
        for (const match of tournament.matches) {
            if (!match.sessionId || match.state === `completed`) {
                continue;
            }

            this.closeMatchSession(match.sessionId, { kind: `cancelled` });
        }
    }

    private async resolveClaimWin(tournamentId: string, matchId: string) {
        await this.withTournamentLock(tournamentId, async () => {
            const claim = this.activeClaimWins.get(matchId);
            if (!claim) {
                return;
            }

            clearTimeout(claim.timer);
            this.activeClaimWins.delete(matchId);

            const tournament = await this.requireTournament(tournamentId);
            if (tournament.status !== `live`) {
                this.emitSessionClaimWin({
                    sessionId: claim.sessionId,
                    state: null,
                } satisfies SessionClaimWinEvent);
                return;
            }

            const match = tournament.matches.find((m) => m.id === matchId);
            if (!match || match.state !== `in-progress` || !match.sessionId) {
                this.emitSessionClaimWin({
                    sessionId: claim.sessionId,
                    state: null,
                } satisfies SessionClaimWinEvent);
                return;
            }

            if (claim.sessionId !== match.sessionId || claim.gameNumber !== match.currentGameNumber) {
                this.emitSessionClaimWin({
                    sessionId: claim.sessionId,
                    state: null,
                } satisfies SessionClaimWinEvent);
                return;
            }

            // Double-check: if opponent joined in the meantime, cancel
            const session = this.sessionManager.getSessionInfo(match.sessionId);
            if (session) {
                const connectedCount = session.players.filter((p) => p.connection.status === `connected`).length;
                if (connectedCount >= 2 || session.state.status !== `lobby`) {
                    this.emitSessionClaimWin({
                        sessionId: match.sessionId,
                        state: null,
                    } satisfies SessionClaimWinEvent);
                    return;
                }
            }

            // Award walkover to claimant
            const sessionId = match.sessionId;
            this.completeMatchSet(tournament, match, claim.claimantProfileId, `walkover`);
            tournament.activity.unshift(createTournamentActivity(
                null,
                `claim-win-awarded`,
                `Win claim awarded for match ${match.order} in round ${match.round}. Opponent did not join in time.`,
            ));

            await this.reconcileTournamentRecord(tournament);
            tournament.updatedAt = Date.now();
            await this.tournamentRepository.saveTournament(tournament);
            this.broadcastTournamentUpdate(tournament);

            // Notify both players
            for (const slot of match.slots) {
                if (slot.profileId) {
                    const isWinner = slot.profileId === claim.claimantProfileId;
                    this.emitTournamentNotification(slot.profileId, {
                        tournamentId: tournament.id,
                        kind: `claim-win-awarded`,
                        message: isWinner
                            ? `Your win claim was awarded. You advance in ${tournament.name}.`
                            : `You forfeited your match in ${tournament.name} by not joining in time.`,
                    } satisfies TournamentNotificationEvent);
                }
            }

            if (sessionId) {
                this.emitSessionClaimWin({
                    sessionId,
                    state: null,
                } satisfies SessionClaimWinEvent);
            }
        });
    }

    /** Approves an extension by moving the join deadline back, on top of the current deadline. */
    private approveExtension(
        tournament: TournamentRecord,
        match: TournamentMatch,
        extension: TournamentExtensionRequest,
        resolvedByProfileId: string | null,
        now: number,
    ) {
        extension.status = `approved`;
        extension.resolvedByProfileId = resolvedByProfileId;
        extension.resolvedAt = now;

        const timeoutMs = tournament.matchJoinTimeoutMinutes * 60_000;
        const extensionMs = getMatchExtensionMinutes(tournament) * 60_000;
        const oldDeadline = (match.startedAt ?? now) + timeoutMs;
        // New startedAt so that new deadline = max(now, oldDeadline) + extensionMs
        match.startedAt = Math.max(now, oldDeadline) + extensionMs - timeoutMs;
        this.syncSessionTournamentInfo(tournament, match);
    }

    async requestExtension(tournamentId: string, matchId: string, user: AccountUserProfile): Promise<TournamentDetail> {
        const tournament = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            if (tournament.matchJoinTimeoutMinutes === 0) {
                throw new SessionError(`Extensions are not needed when there is no join timeout.`);
            }
            if (tournament.status !== `live`) {
                throw new SessionError(`Extensions can only be requested during live tournaments.`);
            }

            const match = getMatchById(tournament, matchId);
            if (!matchContainsProfileId(match, user.id)) {
                throw new SessionError(`You are not a participant in this match.`);
            }

            if (match.state !== `in-progress` || !match.sessionId || !match.startedAt) {
                throw new SessionError(`This match is not eligible for an extension.`);
            }

            if (hasPendingExtensionForMatchGame(tournament, matchId, match.currentGameNumber)) {
                throw new SessionError(`An extension request is already pending for this match.`);
            }

            // Extensions give a late player more time to join; the player who is already waiting does not need one.
            const isWaitingInLobby = this.sessionManager.getSessionInfo(match.sessionId)?.players
                .some((player) => player.profileId === user.id && player.connection.status === `connected`) ?? false;
            if (isWaitingInLobby) {
                throw new SessionError(`You are already in the match. Extensions are for players who need more time to join.`);
            }

            // Enforce 1 extension per player per game in a best-of series.
            const userExtensionCount = tournament.extensionRequests.filter((r) =>
                isExtensionForMatchGame(r, matchId, match.currentGameNumber) && r.requestedByProfileId === user.id).length;
            if (userExtensionCount >= 1) {
                throw new SessionError(`You have already used your extension request for this match.`);
            }

            // Cancel any active claim win — extension blocks it
            if (match.sessionId && this.getActiveClaimWinForMatch(match)) {
                this.cancelClaimWin(matchId, match.sessionId);
            }

            const extensionRequest: TournamentExtensionRequest = {
                id: randomUUID(),
                matchId,
                gameNumber: match.currentGameNumber,
                requestedByProfileId: user.id,
                requestedByDisplayName: user.username,
                requestedAt: Date.now(),
                status: `pending`,
                resolvedByProfileId: null,
                resolvedAt: null,
            };

            tournament.extensionRequests.push(extensionRequest);
            tournament.updatedAt = Date.now();
            tournament.activity.unshift(createTournamentActivity(
                user, 
                `extension-requested`,
                `${user.username} requested a time extension for match ${match.order} in round ${match.round}.`,
            ));

            if (tournament.extensionApproval === `automatic`) {
                this.approveExtension(tournament, match, extensionRequest, null, Date.now());
                tournament.activity.unshift(createTournamentActivity(
                    null,
                    `extension-resolved`,
                    `Automatically approved time extension for ${user.username} (+${getMatchExtensionMinutes(tournament)} min).`,
                ));
                this.emitTournamentNotification(user.id, {
                    tournamentId: tournament.id,
                    kind: `extension-resolved`,
                    message: `Your extension request in ${tournament.name} was approved (+${getMatchExtensionMinutes(tournament)} min).`,
                } satisfies TournamentNotificationEvent);
                await this.tournamentRepository.saveTournament(tournament);
                return tournament;
            }

            this.syncSessionTournamentInfo(tournament, match);

            // Notify all organizers (creator + per-tournament organizers)
            const organizerIds = new Set([tournament.createdByProfileId, ...tournament.organizers]);
            organizerIds.delete(user.id); // Don't notify the requester if they're an organizer
            for (const organizerId of organizerIds) {
                this.emitTournamentNotification(organizerId, {
                    tournamentId: tournament.id,
                    kind: `extension-requested`,
                    message: `${user.username} requested a time extension in ${tournament.name}.`,
                } satisfies TournamentNotificationEvent);
            }

            await this.tournamentRepository.saveTournament(tournament);
            return tournament;
        });

        this.broadcastTournamentUpdate(tournament);
        return this.toDetail(tournament, user);
    }

    async resolveExtension(tournamentId: string, extensionId: string, approve: boolean, user: AccountUserProfile): Promise<TournamentDetail> {
        const { tournament, shouldBroadcastUpdate, errorMessage } = await this.withTournamentLock(tournamentId, async () => {
            const tournament = await this.requireTournament(tournamentId);
            this.assertCanManageTournament(user, tournament);

            const extension = tournament.extensionRequests.find((r) => r.id === extensionId);
            if (!extension) {
                throw new SessionError(`Extension request not found.`);
            }

            const now = Date.now();
            let shouldBroadcastUpdate = false;
            const expiredPendingExtensions = this.expireStalePendingExtensions(tournament, now, extension.matchId);
            if (expiredPendingExtensions) {
                tournament.updatedAt = now;
                shouldBroadcastUpdate = true;
            }

            const refreshedExtension = tournament.extensionRequests.find((entry) => entry.id === extensionId);
            if (!refreshedExtension) {
                throw new SessionError(`Extension request not found.`);
            }

            if (tournament.status !== `live`) {
                if (shouldBroadcastUpdate) {
                    await this.tournamentRepository.saveTournament(tournament);
                }

                return {
                    tournament,
                    shouldBroadcastUpdate,
                    errorMessage: `Extension requests can only be resolved during live tournaments.`,
                };
            }

            if (refreshedExtension.status !== `pending`) {
                if (shouldBroadcastUpdate) {
                    await this.tournamentRepository.saveTournament(tournament);
                }

                return {
                    tournament,
                    shouldBroadcastUpdate,
                    errorMessage: refreshedExtension.resolvedByProfileId === null
                        ? `This extension request has expired.`
                        : `This extension request has already been resolved.`,
                };
            }

            const match = tournament.matches.find((entry) => entry.id === refreshedExtension.matchId) ?? null;
            if (
                !match
                || match.state !== `in-progress`
                || !match.sessionId
                || !match.startedAt
                || getExtensionGameNumber(refreshedExtension) !== match.currentGameNumber
            ) {
                this.denyPendingExtension(
                    tournament,
                    refreshedExtension,
                    now,
                    `extension-invalidated`,
                    `Extension request from ${refreshedExtension.requestedByDisplayName} expired because the match state changed before it was resolved.`,
                    `Your extension request in ${tournament.name} expired because the match state changed before it was resolved.`,
                );
                tournament.updatedAt = now;
                await this.tournamentRepository.saveTournament(tournament);
                return {
                    tournament,
                    shouldBroadcastUpdate: true,
                    errorMessage: `This extension request is no longer eligible to be resolved.`,
                };
            }

            const extensionMinutes = getMatchExtensionMinutes(tournament);
            if (approve) {
                this.approveExtension(tournament, match, refreshedExtension, user.id, now);
            } else {
                refreshedExtension.status = `denied`;
                refreshedExtension.resolvedByProfileId = user.id;
                refreshedExtension.resolvedAt = now;
                this.syncSessionTournamentInfo(tournament, match);
            }

            tournament.updatedAt = now;
            tournament.activity.unshift(createTournamentActivity(
                user,
                `extension-resolved`,
                approve
                    ? `Approved time extension for ${refreshedExtension.requestedByDisplayName} (+${extensionMinutes} min).`
                    : `Denied time extension for ${refreshedExtension.requestedByDisplayName}.`,
            ));

            // Notify the requesting player
            this.emitTournamentNotification(refreshedExtension.requestedByProfileId, {
                tournamentId: tournament.id,
                kind: `extension-resolved`,
                message: approve
                    ? `Your extension request in ${tournament.name} was approved (+${extensionMinutes} min).`
                    : `Your extension request in ${tournament.name} was denied.`,
            } satisfies TournamentNotificationEvent);

            await this.tournamentRepository.saveTournament(tournament);
            return {
                tournament,
                shouldBroadcastUpdate: true,
                errorMessage: null,
            };
        });

        if (shouldBroadcastUpdate) {
            this.broadcastTournamentUpdate(tournament);
        }
        if (errorMessage) {
            throw new SessionError(errorMessage);
        }
        return this.toDetail(tournament, user);
    }
}
