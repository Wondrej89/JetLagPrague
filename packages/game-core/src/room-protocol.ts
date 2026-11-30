import type { RoleView } from './types';
import type { TeamId } from './match-types';

export const PUBLIC_GAME_SIZE = 'medium';
export const ROOM_CANCELLED_CODE = 4005;

export interface PidRefreshStatus {
  state: 'preparing' | 'ready' | 'failed';
  day: string;
}
export const FOUNDER_GPS_LIMITS = { gpsMaxAgeMs: 30_000, gpsMaxAccuracyM: 100 } as const;

export interface RoomSession {
  code: string;
  roomId: string;
  token: string;
}

export interface RoomCredentials extends RoomSession {
  recoveryCode: string;
}

export interface RoomSnapshot {
  code: string;
  roomId: string;
  team: TeamId;
  status: 'waiting' | 'playing' | 'finished';
  connectedTeams: TeamId[];
  revision: number;
  serverNow: number;
  clockRunning: boolean;
  canCancel?: boolean;
  reference: boolean;
  view: RoleView;
  previousRound?: Pick<RoleView, 'events' | 'questions' | 'role'>;
}
