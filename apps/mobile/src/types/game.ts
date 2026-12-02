// Shared game types for frontend components

export type CorpAlignment = 'Federation' | 'Pirate' | 'Independent';
export type CorpRole = 'Leader' | 'Officer' | 'Member';
export type CorpJoinPolicy = 'open' | 'request' | 'invite';

/** Alignment-specific leader titles */
export const LEADER_TITLES: Record<CorpAlignment, string> = {
  Federation: 'Commodore',
  Pirate: 'Overlord',
  Independent: 'Director',
};

export interface Corporation {
  id: string;
  name: string;
  galaxyId?: string;
  alignment: CorpAlignment;
  leaderId: string;
  leaderTitle?: string; // Commodore, Overlord, or Director
  joinPolicy?: CorpJoinPolicy; // defaults to 'open'
  memberCount: number;
  maxMembers: number;
  bank: {
    credits: number;
  };
  policies: {
    storage: { view: boolean; deposit: boolean; withdraw: boolean };
    defenses: { view: boolean; place: boolean; clear: boolean };
    planet: { build: boolean };
    bank: { spend: boolean };
  };
  notices?: {
    text: string;
    updatedAt?: any;
    updatedBy?: string;
  };
  createdAt?: any;
}

export interface CorpMember {
  playerId: string;
  displayName: string;
  role: CorpRole;
  joinedAt: FirebaseFirestore.Timestamp;
  lastActive?: FirebaseFirestore.Timestamp;
  /**
   * Corp alignment spec §3.3 — ISO stamp of when this member's record
   * crossed the banner's hostility ceiling. Non-null = grace clock running.
   */
  outOfBannerSince?: string | null;
}

/**
 * Corp alignment spec §12 — what the banner surfaces need. Display mirror of
 * `corpBannerStatus` in @bbs/contracts; the server is the only authority on
 * every number here (the client never recomputes a fee or a ceiling).
 */
export interface CorpBannerStatus {
  /** Master switch. False ⇒ the banner is cosmetic; hide every control. */
  enabled: boolean;
  joinTolerance: number;
  inTolerance: boolean;
  outOfBannerSince: string | null;
  dischargeAt: string | null;
  outOfToleranceCount: number;
  flip: {
    fee: number;
    free: boolean;
    cooldownUntil: string | null;
    conflicts: { federation: string[]; pirate: string[] };
  };
}

/** Pending join request stored at corps/{corpId}/requests/{playerId} */
export interface CorpJoinRequest {
  playerId: string;
  displayName: string;
  requestedAt?: any;
  status: 'pending' | 'approved' | 'rejected' | 'accepted';
}

export interface CorpsListItem {
  corpId: string;
  name: string;
  alignment: CorpAlignment;
  memberCount: number;
  maxMembers: number;
  leaderName: string;
  hasOpenings: boolean;
  bankBalance: number;
  joinPolicy: 'open' | 'request' | 'invite';
  /**
   * The viewer's own join request here, from the server (corps.list
   * `myRequest`): pending / rejected / none. The browse list's "Pending"
   * label derives from THIS — never from device storage.
   */
  myRequest: 'pending' | 'rejected' | null;
}

export interface CorpAsset {
  id: string;
  type: 'ship' | 'cargo' | 'credits' | 'deployable';
  name: string;
  value: number;
  addedBy: string;
  addedAt: FirebaseFirestore.Timestamp;
}

export interface CorpLogEntry {
  id: string;
  timestamp: FirebaseFirestore.Timestamp;
  type: 'member' | 'bank' | 'asset' | 'policy';
  playerId: string;
  playerName: string;
  data: {
    action: string;
    amount?: number;
    details?: any;
  };
}

export interface CorpsGetInfoResponse {
  corporation: Corporation;
  members: CorpMember[];
  assets: CorpAsset[];
  recentLogs: CorpLogEntry[];
  playerRole: CorpRole;
}

export interface CorpsListResponse {
  corporations: CorpsListItem[];
  total: number;
  hasMore: boolean;
}

// Faction Space types (Spec 10)
export type TerritoryType = 'federation' | 'pirate' | 'unincorporated';

export type StarportService =
  | 'shipPurchase'
  | 'warpDriveInstall'
  | 'warpDriveUpgrade'
  | 'repair'
  | 'upgrades'
  | 'shipServices';

export interface Starport {
  id: string;
  galaxyId: string;
  sectorId: string;
  faction: TerritoryType;
  name: string;
  services: StarportService[];
}

export interface StarportServiceInfo {
  service: string;
  available: boolean;
  name: string;
  description: string;
  icon: string;
}

export interface WarpResult {
  route: string[];
  distance: number;
  turnCost: number;
  turnsRemaining: number;
  currentSectorId: string;
  interrupted?: boolean;
  npcEncounter?: any;
  hopsCompleted?: number;
  totalHops?: number;
}

// (v2.0.4) The WARP_* drive cost constants are gone: drive pricing rides the
// wire via ship.shipyard's `drives` block — one copy, the domain catalog.

// Extend the global namespace to include FirebaseFirestore types
declare global {
  namespace FirebaseFirestore {
    interface Timestamp {
      seconds: number;
      nanoseconds: number;
    }
  }
}