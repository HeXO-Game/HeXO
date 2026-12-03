import { authCollectionsMigration } from './001-auth-collections';
import { gameHistoryMigration } from './002-game-history';
import { eloUsersIndexMigration } from './003-elo-users-index';
import { metricsMigration } from './004-metrics';
import { sandboxPositionsMigration } from './005-sandbox-positions';
import { serverSettingsMigration } from './006-server-settings';
import k007 from "./007-fix-elo-new-users";
import { tournamentsMigration } from './008-tournaments';
import { boardThemePreferencesMigration } from './009-board-theme-preferences';
import { playerColorIndicesMigration } from './010-player-color-indices';
import { lastGamePlayedAtMigration } from './011-last-game-played-at';
import { sandboxOriginalPositionMigration } from './012-sandbox-original-position';
import { tournamentFinalStandingsMigration } from './013-tournament-final-standings';
import { gamePlayerProfileSnapshotsMigration } from './014-game-player-profile-snapshots';
import type { DatabaseMigration } from './types';

export const databaseMigrations: readonly DatabaseMigration[] = [
    authCollectionsMigration,
    gameHistoryMigration,
    eloUsersIndexMigration,
    metricsMigration,
    sandboxPositionsMigration,
    serverSettingsMigration,
    k007,
    tournamentsMigration,
    boardThemePreferencesMigration,
    playerColorIndicesMigration,
    lastGamePlayedAtMigration,
    sandboxOriginalPositionMigration,
    tournamentFinalStandingsMigration,
    gamePlayerProfileSnapshotsMigration,
];
