-- Big Bang Smugglers Community Edition baseline schema.
-- Generated from source migrations through 0091_local_account_token_not_before.
SET search_path TO public;--> statement-breakpoint
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable; skipping extension';
END $$;--> statement-breakpoint

--
--




--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--



--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--



--
-- Name: admin_role; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.admin_role AS ENUM (
    'owner',
    'admin',
    'moderator',
    'viewer'
);--> statement-breakpoint


--
-- Name: ban_scope; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.ban_scope AS ENUM (
    'account',
    'ip',
    'device'
);--> statement-breakpoint


--
-- Name: broadcast_priority; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.broadcast_priority AS ENUM (
    'info',
    'warning',
    'critical'
);--> statement-breakpoint


--
-- Name: broadcast_style; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.broadcast_style AS ENUM (
    'toast',
    'modal'
);--> statement-breakpoint


--
-- Name: event_cadence; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.event_cadence AS ENUM (
    'adhoc',
    'daily',
    'season'
);--> statement-breakpoint


--
-- Name: event_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.event_status AS ENUM (
    'draft',
    'scheduled',
    'active',
    'ended',
    'archived'
);--> statement-breakpoint


--
-- Name: galaxy_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.galaxy_status AS ENUM (
    'generating',
    'active',
    'ending',
    'archived'
);--> statement-breakpoint


--
-- Name: region; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.region AS ENUM (
    'fed_core',
    'fed_space',
    'inner',
    'middle',
    'outer',
    'outer_rim'
);--> statement-breakpoint


--
-- Name: season_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.season_status AS ENUM (
    'creating',
    'active',
    'ending',
    'finalizing',
    'ended',
    'archived'
);--> statement-breakpoint


--
-- Name: territory; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.territory AS ENUM (
    'federation',
    'pirate',
    'unincorporated'
);--> statement-breakpoint


--
-- Name: bbs_notify_ban_revocation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.bbs_notify_ban_revocation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Account-scope only: ip/device bans identify a machine, not a live stream.
  -- A ban that is already revoked or already expired revokes nothing.
  IF NEW.scope = 'account'
     AND NEW.revoked_at IS NULL
     AND (NEW.expires_at IS NULL OR NEW.expires_at > now()) THEN
    PERFORM pg_notify('bbs_revocations', json_build_object('uid', NEW.value)::text);
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint


--
-- Name: bbs_sector_chart_touch(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.bbs_sector_chart_touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
     AND (NEW.*) IS DISTINCT FROM (OLD.*) THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint




--
-- Name: admin_broadcast_dismissals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_broadcast_dismissals (
    id bigint NOT NULL,
    broadcast_id uuid NOT NULL,
    user_id text NOT NULL,
    dismissed_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.admin_broadcast_dismissals_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.admin_broadcast_dismissals_id_seq OWNED BY public.admin_broadcast_dismissals.id;--> statement-breakpoint


--
-- Name: admin_broadcasts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_broadcasts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    title text NOT NULL,
    message text NOT NULL,
    style public.broadcast_style NOT NULL,
    priority public.broadcast_priority NOT NULL,
    url text,
    url_label text,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: admin_mail; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_mail (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    to_user_id text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    sent_by text NOT NULL,
    feedback_id uuid,
    broadcast_key uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    read_at timestamp with time zone,
    deleted_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: admin_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_users (
    user_id text NOT NULL,
    role public.admin_role NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text,
    notes text
);--> statement-breakpoint


--
-- Name: audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_log (
    id bigint NOT NULL,
    actor_user_id text NOT NULL,
    action text NOT NULL,
    target_kind text,
    target_id text,
    reason text,
    before jsonb,
    after jsonb,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: audit_log_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.audit_log_id_seq OWNED BY public.audit_log.id;--> statement-breakpoint


--
-- Name: auth_reset_codes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_reset_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    uid text NOT NULL,
    code_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    issued_by text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    CONSTRAINT auth_reset_codes_attempts_nonneg CHECK ((attempts >= 0)),
    CONSTRAINT auth_reset_codes_code_hash_shape CHECK ((code_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT auth_reset_codes_expires_after_created CHECK ((expires_at > created_at))
);--> statement-breakpoint


--
-- Name: auth_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    uid text NOT NULL,
    refresh_token_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    client_family text NOT NULL,
    CONSTRAINT auth_sessions_expires_after_created CHECK ((expires_at > created_at)),
    CONSTRAINT auth_sessions_refresh_token_hash_shape CHECK ((refresh_token_hash ~ '^[0-9a-f]{64}$'::text))
);--> statement-breakpoint


--
-- Name: ban_evasion_review; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ban_evasion_review (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    matched_ban_id uuid NOT NULL,
    detected_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved boolean DEFAULT false NOT NULL,
    resolution text
);--> statement-breakpoint


--
-- Name: bank_bonds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bank_bonds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    principal bigint NOT NULL,
    yield_cap_bps integer NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    purchased_at timestamp with time zone DEFAULT now() NOT NULL,
    matures_at timestamp with time zone NOT NULL,
    settled_at timestamp with time zone,
    yield_paid bigint DEFAULT 0 NOT NULL,
    principal_returned bigint DEFAULT 0 NOT NULL,
    fee_paid bigint DEFAULT 0 NOT NULL,
    CONSTRAINT bank_bonds_active_untouched CHECK (((status <> 'active'::text) OR ((yield_paid = 0) AND (principal_returned = 0) AND (fee_paid = 0)))),
    CONSTRAINT bank_bonds_amounts_nonneg CHECK (((yield_paid >= 0) AND (principal_returned >= 0) AND (fee_paid >= 0))),
    CONSTRAINT bank_bonds_cap_range CHECK (((yield_cap_bps >= 0) AND (yield_cap_bps <= 10000))),
    CONSTRAINT bank_bonds_early CHECK (((status <> 'redeemed'::text) OR ((yield_paid = 0) AND ((principal_returned + fee_paid) = principal)))),
    CONSTRAINT bank_bonds_forfeit CHECK (((status <> 'forfeited'::text) OR ((yield_paid = 0) AND (principal_returned = 0) AND (fee_paid = 0)))),
    CONSTRAINT bank_bonds_principal_exact CHECK (((status <> ALL (ARRAY['matured'::text, 'season_settled'::text])) OR ((principal_returned = principal) AND (fee_paid = 0)))),
    CONSTRAINT bank_bonds_principal_pos CHECK ((principal > 0)),
    CONSTRAINT bank_bonds_settled CHECK (((status = 'active'::text) = (settled_at IS NULL))),
    CONSTRAINT bank_bonds_status CHECK ((status = ANY (ARRAY['active'::text, 'matured'::text, 'redeemed'::text, 'season_settled'::text, 'forfeited'::text]))),
    CONSTRAINT bank_bonds_term CHECK ((matures_at > purchased_at)),
    CONSTRAINT bank_bonds_yield_cap CHECK (((yield_paid * 10000) <= (principal * yield_cap_bps)))
);--> statement-breakpoint


--
-- Name: bank_pool; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bank_pool (
    galaxy_id text NOT NULL,
    balance bigint DEFAULT 0 NOT NULL,
    total_in bigint DEFAULT 0 NOT NULL,
    total_paid bigint DEFAULT 0 NOT NULL,
    total_burned bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bank_pool_balance_nonneg CHECK ((balance >= 0)),
    CONSTRAINT bank_pool_ledger CHECK ((balance = ((total_in - total_paid) - total_burned))),
    CONSTRAINT bank_pool_totals_nonneg CHECK (((total_in >= 0) AND (total_paid >= 0) AND (total_burned >= 0)))
);--> statement-breakpoint


--
-- Name: bans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scope public.ban_scope NOT NULL,
    value text NOT NULL,
    reason text NOT NULL,
    notes text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by text
);--> statement-breakpoint


--
-- Name: bounties; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bounties (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    target_player_id uuid NOT NULL,
    source text NOT NULL,
    posted_by_player_id uuid,
    amount bigint NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    collected_by_player_id uuid,
    resolved_at timestamp with time zone,
    CONSTRAINT bounty_amount_pos CHECK ((amount > 0))
);--> statement-breakpoint


--
-- Name: bounty_claims; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bounty_claims (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    hunter_player_id uuid NOT NULL,
    faction text NOT NULL,
    amount bigint NOT NULL,
    source_player_id uuid,
    source_handle text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    redeemed_at timestamp with time zone,
    CONSTRAINT bounty_claim_amount_pos CHECK ((amount > 0))
);--> statement-breakpoint


--
-- Name: chat_silences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chat_silences (
    id bigint NOT NULL,
    player_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    until timestamp with time zone NOT NULL,
    reason text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    revoked_by text
);--> statement-breakpoint


--
-- Name: chat_silences_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.chat_silences_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: chat_silences_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.chat_silences_id_seq OWNED BY public.chat_silences.id;--> statement-breakpoint


--
-- Name: combat_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.combat_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    attacker_player_id uuid,
    defender_player_id uuid,
    npc_id uuid,
    kind text NOT NULL,
    outcome jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: comms_mentions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comms_mentions (
    id bigint NOT NULL,
    galaxy_id text NOT NULL,
    message_id bigint NOT NULL,
    player_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    seen_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: comms_mentions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.comms_mentions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: comms_mentions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.comms_mentions_id_seq OWNED BY public.comms_mentions.id;--> statement-breakpoint


--
-- Name: comms_reads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comms_reads (
    player_id uuid NOT NULL,
    channel text NOT NULL,
    last_seen_id bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT comms_reads_channel CHECK ((channel = ANY (ARRAY['galaxy'::text, 'corp'::text, 'hails'::text])))
);--> statement-breakpoint


--
-- Name: corp_invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.corp_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    corp_id uuid NOT NULL,
    player_id uuid NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: corp_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.corp_ledger (
    id bigint NOT NULL,
    corp_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    actor_player_id uuid,
    actor_handle text,
    action text NOT NULL,
    amount bigint,
    target_player_id uuid,
    target_handle text,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT corp_ledger_action CHECK ((action = ANY (ARRAY['bank_deposit'::text, 'bank_withdraw'::text, 'fleet_loot'::text, 'port_upkeep'::text, 'port_levy'::text, 'corp_founded'::text, 'member_joined'::text, 'member_left'::text, 'member_kicked'::text, 'member_promoted'::text, 'member_demoted'::text, 'leadership_transferred'::text, 'invite_sent'::text, 'request_approved'::text, 'request_rejected'::text, 'policies_updated'::text, 'join_policy_changed'::text, 'notice_updated'::text, 'banner_changed'::text, 'port_fortified'::text]))),
    CONSTRAINT corp_ledger_bank_amount CHECK (((action <> ALL (ARRAY['bank_deposit'::text, 'bank_withdraw'::text, 'fleet_loot'::text, 'port_upkeep'::text, 'port_levy'::text])) OR (amount IS NOT NULL)))
);--> statement-breakpoint


--
-- Name: corp_ledger_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.corp_ledger_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: corp_ledger_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.corp_ledger_id_seq OWNED BY public.corp_ledger.id;--> statement-breakpoint


--
-- Name: corp_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.corp_members (
    corp_id uuid NOT NULL,
    player_id uuid NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    joined_at timestamp with time zone DEFAULT now() NOT NULL,
    out_of_banner_since timestamp with time zone
);--> statement-breakpoint


--
-- Name: corp_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.corp_messages (
    id bigint NOT NULL,
    corp_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    handle text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT corp_messages_body_len CHECK (((char_length(body) >= 1) AND (char_length(body) <= 500)))
);--> statement-breakpoint


--
-- Name: corp_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.corp_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: corp_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.corp_messages_id_seq OWNED BY public.corp_messages.id;--> statement-breakpoint


--
-- Name: corps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.corps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    name text NOT NULL,
    legacy_key text,
    leader_player_id uuid NOT NULL,
    join_policy text DEFAULT 'request'::text NOT NULL,
    bank_credits bigint DEFAULT 0 NOT NULL,
    policies jsonb DEFAULT '{}'::jsonb NOT NULL,
    member_cap integer DEFAULT 10 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    notice text,
    alignment text DEFAULT 'independent'::text NOT NULL,
    alignment_changed_at timestamp with time zone,
    founded_by_player_id uuid NOT NULL,
    levy_collected bigint DEFAULT 0 NOT NULL,
    CONSTRAINT corp_alignment_enum CHECK ((alignment = ANY (ARRAY['federation'::text, 'independent'::text, 'pirate'::text]))),
    CONSTRAINT corp_bank_nonneg CHECK ((bank_credits >= 0)),
    CONSTRAINT corp_levy_collected_nonneg CHECK ((levy_collected >= 0))
);--> statement-breakpoint


--
-- Name: credit_ledger_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credit_ledger_daily (
    galaxy_id text NOT NULL,
    day date NOT NULL,
    category text NOT NULL,
    kind text NOT NULL,
    amount bigint DEFAULT 0 NOT NULL,
    entries integer DEFAULT 0 NOT NULL,
    CONSTRAINT credit_ledger_amount_nonneg CHECK ((amount >= 0)),
    CONSTRAINT credit_ledger_category CHECK ((category = ANY (ARRAY['starter_grant'::text, 'trade_sell'::text, 'npc_trade_sell'::text, 'contraband_sale'::text, 'port_tax_skim'::text, 'npc_loot'::text, 'siege_loot'::text, 'raze_loot'::text, 'port_levy'::text, 'port_stake_dividend'::text, 'faction_bounty'::text, 'mission_reward'::text, 'goal_reward'::text, 'landmark_payout'::text, 'planet_export'::text, 'ship_trade_in'::text, 'ship_rung_refund'::text, 'trading_post_sales'::text, 'bond_yield'::text, 'trade_buy'::text, 'trade_tax'::text, 'npc_trade_buy'::text, 'contraband_buy'::text, 'fines'::text, 'bribes'::text, 'pirate_tribute'::text, 'arrest_seizure'::text, 'bounty_payoff'::text, 'bounty_post_fee'::text, 'ship_purchase'::text, 'ship_upgrade'::text, 'ship_rename'::text, 'ship_refit'::text, 'epic_recommission'::text, 'repairs'::text, 'munitions'::text, 'provisions'::text, 'port_intel'::text, 'defense_contract'::text, 'limpet_sweep'::text, 'informant_hire'::text, 'item_purchase'::text, 'merc_hire'::text, 'merc_wages'::text, 'planet_claim'::text, 'planet_structure'::text, 'planet_mines'::text, 'starbase_build'::text, 'trading_post_build'::text, 'corp_creation'::text, 'corp_banner_fee'::text, 'port_upkeep'::text, 'port_fortify'::text, 'port_stake'::text, 'bond_early_fee'::text, 'luxury_purchase'::text, 'corp_dissolved'::text, 'asset_forfeit'::text, 'admin_reset'::text, 'enrollment_reaped'::text]))),
    CONSTRAINT credit_ledger_entries_nonneg CHECK ((entries >= 0)),
    CONSTRAINT credit_ledger_faucets CHECK (((kind = 'faucet'::text) = (category = ANY (ARRAY['starter_grant'::text, 'trade_sell'::text, 'npc_trade_sell'::text, 'contraband_sale'::text, 'port_tax_skim'::text, 'npc_loot'::text, 'siege_loot'::text, 'raze_loot'::text, 'port_levy'::text, 'port_stake_dividend'::text, 'faction_bounty'::text, 'mission_reward'::text, 'goal_reward'::text, 'landmark_payout'::text, 'planet_export'::text, 'ship_trade_in'::text, 'ship_rung_refund'::text, 'trading_post_sales'::text, 'bond_yield'::text])))),
    CONSTRAINT credit_ledger_kind CHECK ((kind = ANY (ARRAY['faucet'::text, 'sink'::text])))
);--> statement-breakpoint


--
-- Name: deployables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.deployables (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    owner_player_id uuid NOT NULL,
    kind text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    deployed_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    CONSTRAINT deploy_qty_pos CHECK ((quantity > 0))
);--> statement-breakpoint


--
-- Name: devices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.devices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    device_key text NOT NULL,
    platform text NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: dominion_accruals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dominion_accruals (
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    boundary_at timestamp with time zone NOT NULL,
    points bigint NOT NULL,
    ports integer DEFAULT 0 NOT NULL,
    planets integer DEFAULT 0 NOT NULL,
    structure_levels integer DEFAULT 0 NOT NULL,
    starbases integer DEFAULT 0 NOT NULL,
    CONSTRAINT dominion_accruals_holdings_nonneg CHECK (((ports >= 0) AND (planets >= 0) AND (structure_levels >= 0) AND (starbases >= 0))),
    CONSTRAINT dominion_accruals_points_pos CHECK ((points > 0))
);--> statement-breakpoint


--
-- Name: epic_recommissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.epic_recommissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    goal_id text NOT NULL,
    ship_class_key text NOT NULL,
    fee bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT epic_recommissions_fee_pos CHECK ((fee > 0))
);--> statement-breakpoint


--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id text NOT NULL,
    galaxy_id text NOT NULL,
    cadence public.event_cadence NOT NULL,
    status public.event_status DEFAULT 'active'::public.event_status NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    tier text,
    faction text,
    min_standing integer,
    min_alignment integer,
    start_at timestamp with time zone,
    end_at timestamp with time zone,
    recurrence text DEFAULT 'none'::text NOT NULL,
    objectives jsonb NOT NULL,
    rewards jsonb NOT NULL,
    created_by text DEFAULT 'system'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: feature_flags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feature_flags (
    key text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    rules jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: feed_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feed_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text,
    player_id uuid,
    message_type text NOT NULL,
    category text NOT NULL,
    severity text DEFAULT 'info'::text NOT NULL,
    message text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: feed_pins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feed_pins (
    event_id bigint NOT NULL,
    galaxy_id text NOT NULL,
    pinned_by text NOT NULL,
    note text,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: feed_reactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feed_reactions (
    id bigint NOT NULL,
    event_id bigint NOT NULL,
    player_id uuid NOT NULL,
    reaction_type text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: feed_reactions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.feed_reactions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: feed_reactions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.feed_reactions_id_seq OWNED BY public.feed_reactions.id;--> statement-breakpoint


--
-- Name: feedback; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feedback (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    handle text,
    galaxy_id text,
    body text NOT NULL,
    platform text,
    app_version text,
    status text DEFAULT 'new'::text NOT NULL,
    responded_by text,
    responded_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: fleet_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fleet_members (
    fleet_id uuid NOT NULL,
    player_id uuid NOT NULL,
    joined_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: fleets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fleets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    corp_id uuid NOT NULL,
    leader_player_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: galaxies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.galaxies (
    id text NOT NULL,
    name text NOT NULL,
    status public.galaxy_status DEFAULT 'generating'::public.galaxy_status NOT NULL,
    sector_count integer NOT NULL,
    seed text NOT NULL,
    pvp_enabled boolean DEFAULT true NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    generation_claimed_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: galaxy_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.galaxy_messages (
    id bigint NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    handle text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    hidden_at timestamp with time zone,
    hidden_by text,
    CONSTRAINT galaxy_messages_body_len CHECK (((char_length(body) >= 1) AND (char_length(body) <= 280)))
);--> statement-breakpoint


--
-- Name: galaxy_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.galaxy_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: galaxy_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.galaxy_messages_id_seq OWNED BY public.galaxy_messages.id;--> statement-breakpoint


--
-- Name: galaxy_passes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.galaxy_passes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    pass text NOT NULL,
    version text NOT NULL,
    seed text NOT NULL,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'applied'::text NOT NULL,
    row_counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    applied_by text DEFAULT 'system'::text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: galaxy_ticks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.galaxy_ticks (
    galaxy_id text NOT NULL,
    kind text NOT NULL,
    boundary_at timestamp with time zone NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: game_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.game_config (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scope text DEFAULT 'global'::text NOT NULL,
    key text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    value jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    change_note text
);--> statement-breakpoint


--
-- Name: game_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.game_log (
    id bigint NOT NULL,
    user_id text NOT NULL,
    galaxy_id text,
    player_id uuid,
    sector_number integer,
    action text NOT NULL,
    target_kind text,
    target_id text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    client text,
    CONSTRAINT game_log_client_len CHECK (((client IS NULL) OR (char_length(client) <= 96)))
);--> statement-breakpoint


--
-- Name: game_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.game_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: game_log_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.game_log_id_seq OWNED BY public.game_log.id;--> statement-breakpoint


--
-- Name: hail_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hail_messages (
    id bigint NOT NULL,
    hail_id bigint NOT NULL,
    author_player_id uuid NOT NULL,
    handle text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    hidden_at timestamp with time zone,
    hidden_by text,
    CONSTRAINT hail_messages_body_len CHECK (((char_length(body) >= 1) AND (char_length(body) <= 280)))
);--> statement-breakpoint


--
-- Name: hail_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.hail_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: hail_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.hail_messages_id_seq OWNED BY public.hail_messages.id;--> statement-breakpoint


--
-- Name: hails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hails (
    id bigint NOT NULL,
    galaxy_id text NOT NULL,
    player_a_id uuid NOT NULL,
    player_b_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_message_at timestamp with time zone,
    last_read_a_id bigint DEFAULT 0 NOT NULL,
    last_read_b_id bigint DEFAULT 0 NOT NULL,
    CONSTRAINT hails_ordered_pair CHECK ((player_a_id < player_b_id))
);--> statement-breakpoint


--
-- Name: hails_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.hails_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: hails_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.hails_id_seq OWNED BY public.hails.id;--> statement-breakpoint


--
-- Name: hazards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hazards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    hazard_type text NOT NULL,
    damage integer DEFAULT 0 NOT NULL,
    trigger_chance_pct integer DEFAULT 100 NOT NULL,
    drifts boolean DEFAULT false NOT NULL
);--> statement-breakpoint


--
-- Name: informants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.informants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    owner_player_id uuid NOT NULL,
    sector_number integer NOT NULL,
    port_name text NOT NULL,
    target_player_id uuid,
    cost integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT informants_cost_nonneg CHECK ((cost >= 0)),
    CONSTRAINT informants_not_self CHECK (((target_player_id IS NULL) OR (target_player_id <> owner_player_id))),
    CONSTRAINT informants_window CHECK ((expires_at > created_at))
);--> statement-breakpoint


--
-- Name: landmarks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.landmarks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    landmark_type text NOT NULL,
    name text NOT NULL,
    "unique" boolean DEFAULT false NOT NULL,
    loot_budget integer,
    effects jsonb DEFAULT '[]'::jsonb NOT NULL
);--> statement-breakpoint


--
-- Name: limpets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.limpets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    owner_player_id uuid NOT NULL,
    state text DEFAULT 'planted'::text NOT NULL,
    planted_sector integer NOT NULL,
    target_player_id uuid,
    target_ship_id uuid,
    attached_at timestamp with time zone,
    last_known_sector integer,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT limpets_attached_shape CHECK ((((state = 'planted'::text) AND (target_player_id IS NULL) AND (target_ship_id IS NULL) AND (attached_at IS NULL) AND (expires_at IS NULL)) OR ((state = 'attached'::text) AND (target_player_id IS NOT NULL) AND (target_ship_id IS NOT NULL) AND (attached_at IS NOT NULL)))),
    CONSTRAINT limpets_state_valid CHECK ((state = ANY (ARRAY['planted'::text, 'attached'::text])))
);--> statement-breakpoint


--
-- Name: local_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.local_accounts (
    uid text NOT NULL,
    login_name text NOT NULL,
    password_hash text NOT NULL,
    email text,
    email_verified boolean DEFAULT false NOT NULL,
    failed_attempts integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_changed_at timestamp with time zone DEFAULT now() NOT NULL,
    token_not_before timestamp with time zone,
    CONSTRAINT local_accounts_failed_attempts_nonneg CHECK ((failed_attempts >= 0)),
    CONSTRAINT local_accounts_login_name_shape CHECK ((login_name ~ '^[a-z0-9_-]{3,24}$'::text)),
    CONSTRAINT local_accounts_password_hash_scheme CHECK ((password_hash ~~ '$scrypt$%'::text)),
    CONSTRAINT local_accounts_uid_shape CHECK ((uid ~ '^l_[0-9a-f]{32}$'::text)),
    CONSTRAINT local_accounts_verified_needs_email CHECK (((NOT email_verified) OR (email IS NOT NULL)))
);--> statement-breakpoint


--
-- Name: merc_contracts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.merc_contracts (
    player_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    tier_key text NOT NULL,
    faction text NOT NULL,
    hired_at timestamp with time zone DEFAULT now() NOT NULL,
    ticks_paid integer DEFAULT 0 NOT NULL,
    last_paid_at timestamp with time zone,
    CONSTRAINT merc_contracts_faction_valid CHECK ((faction = ANY (ARRAY['federation'::text, 'pirate'::text]))),
    CONSTRAINT merc_contracts_ticks_nonneg CHECK ((ticks_paid >= 0))
);--> statement-breakpoint


--
-- Name: moderation_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.moderation_reports (
    id bigint NOT NULL,
    galaxy_id text NOT NULL,
    reporter_player_id uuid NOT NULL,
    kind text DEFAULT 'corp_message'::text NOT NULL,
    corp_message_id bigint,
    snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    resolution text,
    resolved_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    outbox_event_id bigint,
    galaxy_message_id bigint,
    hail_message_id bigint,
    CONSTRAINT moderation_reason_len CHECK (((char_length(reason) >= 1) AND (char_length(reason) <= 500)))
);--> statement-breakpoint


--
-- Name: moderation_reports_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.moderation_reports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: moderation_reports_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.moderation_reports_id_seq OWNED BY public.moderation_reports.id;--> statement-breakpoint


--
-- Name: nav_beacons; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.nav_beacons (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    player_id uuid NOT NULL,
    message text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: npc_encounter_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.npc_encounter_daily (
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    day date NOT NULL,
    outcome text NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    CONSTRAINT npc_encounter_daily_count_nonneg CHECK ((count >= 0)),
    CONSTRAINT npc_encounter_daily_outcome_enum CHECK ((outcome = ANY (ARRAY['ambush'::text, 'hail'::text, 'fought'::text, 'bribed'::text, 'surrendered'::text, 'jettisoned'::text, 'scanned'::text, 'traded'::text, 'robbed'::text])))
);--> statement-breakpoint


--
-- Name: npc_trade_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.npc_trade_ledger (
    npc_id uuid NOT NULL,
    player_id uuid NOT NULL,
    transactions integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT npc_trade_ledger_count_nonneg CHECK ((transactions >= 0))
);--> statement-breakpoint


--
-- Name: npcs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.npcs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    name text NOT NULL,
    npc_type text NOT NULL,
    tier smallint NOT NULL,
    sector_number integer NOT NULL,
    stats jsonb NOT NULL,
    bounty bigint DEFAULT 0 NOT NULL,
    alive boolean DEFAULT true NOT NULL,
    killed_by_player_id uuid,
    killed_at timestamp with time zone,
    named boolean DEFAULT false NOT NULL,
    title text,
    behavior jsonb DEFAULT '{}'::jsonb NOT NULL,
    destination_sector integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: outbox_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outbox_events (
    id bigint NOT NULL,
    galaxy_id text,
    player_id uuid,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone,
    exported_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: outbox_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.outbox_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: outbox_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.outbox_events_id_seq OWNED BY public.outbox_events.id;--> statement-breakpoint


--
-- Name: pending_combat; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_combat (
    player_id uuid NOT NULL,
    npc_id uuid NOT NULL,
    seed integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    resolution text
);--> statement-breakpoint


--
-- Name: planets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.planets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    name text NOT NULL,
    planet_type text NOT NULL,
    owner_player_id uuid,
    claimed_at timestamp with time zone,
    truce_until timestamp with time zone,
    population integer DEFAULT 0 NOT NULL,
    population_cap integer DEFAULT 500 NOT NULL,
    storage jsonb DEFAULT '{}'::jsonb NOT NULL,
    storage_cap integer DEFAULT 2000 NOT NULL,
    garrison integer DEFAULT 0 NOT NULL,
    structures jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_starbase boolean DEFAULT false NOT NULL,
    daily_output jsonb DEFAULT '{}'::jsonb NOT NULL,
    production_ready boolean DEFAULT false NOT NULL,
    next_tick timestamp with time zone,
    vault_credits bigint DEFAULT 0 NOT NULL,
    vault_items jsonb DEFAULT '{}'::jsonb NOT NULL,
    storage_cost jsonb DEFAULT '{}'::jsonb NOT NULL,
    acquired_at timestamp with time zone,
    acquired_from_player_id uuid,
    acquired_via text,
    armory_torps integer DEFAULT 0 NOT NULL,
    CONSTRAINT armory_torps_nonneg CHECK ((armory_torps >= 0)),
    CONSTRAINT planet_acquired_via_enum CHECK (((acquired_via IS NULL) OR (acquired_via = ANY (ARRAY['claim'::text, 'transfer'::text, 'capture'::text])))),
    CONSTRAINT vault_credits_nonneg CHECK ((vault_credits >= 0))
);--> statement-breakpoint


--
-- Name: player_blocks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_blocks (
    player_id uuid NOT NULL,
    blocked_player_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT player_blocks_not_self CHECK ((player_id <> blocked_player_id))
);--> statement-breakpoint


--
-- Name: player_event_progress; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_event_progress (
    event_id text NOT NULL,
    player_id uuid NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    progress jsonb DEFAULT '{}'::jsonb NOT NULL,
    accepted_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    claimed_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: player_goals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_goals (
    player_id uuid NOT NULL,
    goal_id text NOT NULL,
    progress bigint DEFAULT 0 NOT NULL,
    tiers_claimed jsonb DEFAULT '[]'::jsonb NOT NULL
);--> statement-breakpoint


--
-- Name: player_insignia; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_insignia (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    insignia_key text NOT NULL,
    slot text NOT NULL,
    label text NOT NULL,
    granted_by text NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL,
    spent_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: player_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_items (
    player_id uuid NOT NULL,
    item_id text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL
);--> statement-breakpoint


--
-- Name: player_luxuries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_luxuries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    item_key text NOT NULL,
    price bigint NOT NULL,
    port_id uuid,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT player_luxuries_item_key CHECK ((item_key = ANY (ARRAY['full_hold_cloak'::text, 'forged_credentials'::text, 'hull_swap_bay'::text]))),
    CONSTRAINT player_luxuries_price_pos CHECK ((price > 0)),
    CONSTRAINT player_luxuries_shape CHECK ((((item_key = 'forged_credentials'::text) = (port_id IS NOT NULL)) AND ((item_key = 'hull_swap_bay'::text) = (expires_at IS NULL))))
);--> statement-breakpoint


--
-- Name: player_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    device_id uuid,
    platform text NOT NULL,
    app_version text,
    ip text,
    user_agent text,
    geo_city text,
    geo_region text,
    geo_country text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    last_activity_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: player_sightings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.player_sightings (
    player_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    open_sector integer,
    open_at timestamp with time zone,
    cloaked_sector integer,
    cloaked_at timestamp with time zone,
    CONSTRAINT player_sightings_cloaked_pair CHECK (((cloaked_sector IS NULL) = (cloaked_at IS NULL))),
    CONSTRAINT player_sightings_open_pair CHECK (((open_sector IS NULL) = (open_at IS NULL)))
);--> statement-breakpoint


--
-- Name: players; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.players (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    galaxy_id text NOT NULL,
    handle text NOT NULL,
    credits bigint DEFAULT 5000 NOT NULL,
    bank_credits bigint DEFAULT 0 NOT NULL,
    xp bigint DEFAULT 0 NOT NULL,
    level integer DEFAULT 1 NOT NULL,
    turns smallint DEFAULT 250 NOT NULL,
    max_turns smallint DEFAULT 250 NOT NULL,
    last_turn_reset timestamp with time zone DEFAULT now() NOT NULL,
    sector_number integer DEFAULT 0 NOT NULL,
    alignment integer DEFAULT 0 NOT NULL,
    stats jsonb DEFAULT '{}'::jsonb NOT NULL,
    corp_id uuid,
    joined_at timestamp with time zone DEFAULT now() NOT NULL,
    left_at timestamp with time zone,
    pvp_immune_until timestamp with time zone,
    inventory jsonb DEFAULT '{}'::jsonb NOT NULL,
    cloaked_until timestamp with time zone,
    standing jsonb DEFAULT '{}'::jsonb NOT NULL,
    boosters jsonb DEFAULT '{}'::jsonb NOT NULL,
    cosmetics jsonb DEFAULT '{}'::jsonb NOT NULL,
    equipped_event_items jsonb DEFAULT '[]'::jsonb NOT NULL,
    pod_choice jsonb,
    recap_acked_at timestamp with time zone,
    CONSTRAINT alignment_bounds CHECK (((alignment >= '-1000'::integer) AND (alignment <= 1000))),
    CONSTRAINT bank_nonneg CHECK ((bank_credits >= 0)),
    CONSTRAINT credits_nonneg CHECK ((credits >= 0)),
    CONSTRAINT turns_bounds CHECK (((turns >= 0) AND (turns <= max_turns)))
);--> statement-breakpoint


--
-- Name: pooled_ships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pooled_ships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    planet_id uuid NOT NULL,
    donor_player_id uuid,
    donor_handle text NOT NULL,
    class_key text NOT NULL,
    name text NOT NULL,
    holds integer NOT NULL,
    shields integer NOT NULL,
    fighters integer NOT NULL,
    torps integer NOT NULL,
    hull integer NOT NULL,
    upgrades jsonb DEFAULT '{}'::jsonb NOT NULL,
    equipped_items jsonb DEFAULT '[]'::jsonb NOT NULL,
    donated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pooled_stats_nonneg CHECK (((holds >= 0) AND (shields >= 0) AND (fighters >= 0) AND (torps >= 0) AND (hull >= 0)))
);--> statement-breakpoint


--
-- Name: port_attacks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.port_attacks (
    port_id uuid NOT NULL,
    player_id uuid NOT NULL,
    last_attack_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: port_stakes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.port_stakes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    port_id uuid NOT NULL,
    player_id uuid NOT NULL,
    price bigint NOT NULL,
    share_bp integer NOT NULL,
    dividends_earned bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_dividend_at timestamp with time zone,
    CONSTRAINT port_stakes_dividends_nonneg CHECK ((dividends_earned >= 0)),
    CONSTRAINT port_stakes_price_nonneg CHECK ((price >= 0)),
    CONSTRAINT port_stakes_share_range CHECK (((share_bp > 0) AND (share_bp <= 10000)))
);--> statement-breakpoint


--
-- Name: port_stock; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.port_stock (
    port_id uuid NOT NULL,
    commodity text NOT NULL,
    sells boolean DEFAULT true NOT NULL,
    stock integer DEFAULT 0 NOT NULL,
    baseline_stock integer NOT NULL,
    max_stock integer NOT NULL,
    anchor_buy integer NOT NULL,
    anchor_sell integer NOT NULL,
    pressure bigint DEFAULT 0 NOT NULL,
    last_trade_at timestamp with time zone,
    CONSTRAINT stock_bounds CHECK (((stock >= 0) AND (stock <= max_stock)))
);--> statement-breakpoint


--
-- Name: ports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    name text NOT NULL,
    archetype text NOT NULL,
    owner_corp_id uuid,
    captured_at timestamp with time zone,
    destroyed boolean DEFAULT false NOT NULL,
    respawn_at timestamp with time zone,
    services jsonb DEFAULT '[]'::jsonb NOT NULL,
    flags jsonb DEFAULT '{}'::jsonb NOT NULL,
    garrison integer DEFAULT 0 NOT NULL,
    garrison_shields integer DEFAULT 0 NOT NULL,
    garrison_seeded boolean DEFAULT false NOT NULL,
    capturable_until timestamp with time zone,
    delinquent_ticks smallint DEFAULT 0 NOT NULL,
    captured_by_player_id uuid,
    captured_by_handle text,
    owner_corp_name text,
    last_razed_at timestamp with time zone
);--> statement-breakpoint


--
-- Name: presence_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.presence_sessions (
    player_id uuid NOT NULL,
    galaxy_id text NOT NULL,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: push_sends; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_sends (
    id bigint NOT NULL,
    user_id text NOT NULL,
    collapse_key text NOT NULL,
    event_type text NOT NULL,
    outbox_event_id bigint,
    sent_at timestamp with time zone DEFAULT now() NOT NULL,
    tokens_attempted integer DEFAULT 0 NOT NULL,
    tokens_delivered integer DEFAULT 0 NOT NULL,
    dry_run boolean DEFAULT false NOT NULL
);--> statement-breakpoint


--
-- Name: push_sends_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.push_sends_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;--> statement-breakpoint


--
-- Name: push_sends_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.push_sends_id_seq OWNED BY public.push_sends.id;--> statement-breakpoint


--
-- Name: push_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_tokens (
    user_id text NOT NULL,
    token text NOT NULL,
    platform text DEFAULT 'unknown'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    app_version text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_success_at timestamp with time zone,
    failure_count integer DEFAULT 0 NOT NULL,
    disabled_at timestamp with time zone,
    disabled_reason text
);--> statement-breakpoint


--
-- Name: season_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.season_summaries (
    season_id text NOT NULL,
    galaxy_id text NOT NULL,
    name text NOT NULL,
    headline text NOT NULL,
    category_winners jsonb NOT NULL,
    top_board jsonb NOT NULL,
    war jsonb DEFAULT '{}'::jsonb NOT NULL,
    player_count integer NOT NULL,
    ended_at timestamp with time zone NOT NULL
);--> statement-breakpoint


--
-- Name: season_warnings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.season_warnings (
    season_id text NOT NULL,
    threshold_key text NOT NULL,
    announced boolean DEFAULT true NOT NULL,
    fired_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: seasons; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seasons (
    id text NOT NULL,
    galaxy_id text,
    name text NOT NULL,
    status public.season_status DEFAULT 'creating'::public.season_status NOT NULL,
    start_at timestamp with time zone,
    end_at timestamp with time zone,
    max_players integer DEFAULT 100 NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: sector_chart; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sector_chart (
    player_id uuid NOT NULL,
    sector_number integer NOT NULL,
    detail text NOT NULL,
    seen_at timestamp with time zone NOT NULL,
    region text,
    territory text,
    grid_x integer,
    grid_y integer,
    links integer[] DEFAULT '{}'::integer[] NOT NULL,
    poi jsonb,
    live jsonb,
    hazards text[] DEFAULT '{}'::text[] NOT NULL,
    deployables jsonb DEFAULT '[]'::jsonb NOT NULL,
    prices jsonb,
    prices_at timestamp with time zone,
    control jsonb,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sector_chart_detail CHECK ((detail = ANY (ARRAY['ghost'::text, 'empty'::text, 'poi'::text, 'full'::text, 'scan'::text])))
);--> statement-breakpoint


--
-- Name: sector_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sector_links (
    galaxy_id text NOT NULL,
    from_sector integer NOT NULL,
    to_sector integer NOT NULL
);--> statement-breakpoint


--
-- Name: sector_visits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sector_visits (
    player_id uuid NOT NULL,
    sector_number integer NOT NULL,
    first_visited_at timestamp with time zone DEFAULT now() NOT NULL,
    last_visited_at timestamp with time zone DEFAULT now() NOT NULL,
    note text,
    favorite boolean DEFAULT false NOT NULL,
    visit_count integer DEFAULT 1 NOT NULL,
    favorite_tag text
);--> statement-breakpoint


--
-- Name: sector_watch_alerts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sector_watch_alerts (
    owner_player_id uuid NOT NULL,
    sector_number integer NOT NULL,
    entrant_player_id uuid NOT NULL,
    last_alert_at timestamp with time zone NOT NULL
);--> statement-breakpoint


--
-- Name: sectors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sectors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    number integer NOT NULL,
    grid_x integer NOT NULL,
    grid_y integer NOT NULL,
    region public.region NOT NULL,
    territory public.territory DEFAULT 'unincorporated'::public.territory NOT NULL,
    safe_zone boolean DEFAULT false NOT NULL,
    player_name text,
    named_by_player_id uuid
);--> statement-breakpoint


--
-- Name: setup_code; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.setup_code (
    id boolean DEFAULT true NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    issued_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT setup_code_attempts_nonneg CHECK ((attempts >= 0)),
    CONSTRAINT setup_code_code_hash_shape CHECK ((code_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT setup_code_issued_by_known CHECK ((issued_by = ANY (ARRAY['boot'::text, 'cli'::text]))),
    CONSTRAINT setup_code_single_row CHECK (id)
);--> statement-breakpoint


--
-- Name: ship_cargo; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ship_cargo (
    ship_id uuid NOT NULL,
    commodity text NOT NULL,
    units integer DEFAULT 0 NOT NULL,
    contraband boolean DEFAULT false NOT NULL,
    avg_cost integer DEFAULT 0 NOT NULL,
    CONSTRAINT avg_cost_nonneg CHECK ((avg_cost >= 0)),
    CONSTRAINT units_nonneg CHECK ((units >= 0))
);--> statement-breakpoint


--
-- Name: ships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    player_id uuid NOT NULL,
    class_key text NOT NULL,
    name text NOT NULL,
    active boolean DEFAULT false NOT NULL,
    holds integer NOT NULL,
    shields integer NOT NULL,
    fighters integer NOT NULL,
    torps integer NOT NULL,
    upgrades jsonb DEFAULT '{}'::jsonb NOT NULL,
    equipped_items jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    landed_on_planet uuid,
    hull integer NOT NULL,
    purchase_price integer,
    CONSTRAINT ship_hull_nonneg CHECK ((hull >= 0)),
    CONSTRAINT ship_stats_nonneg CHECK (((holds >= 0) AND (shields >= 0) AND (fighters >= 0) AND (torps >= 0)))
);--> statement-breakpoint


--
-- Name: stations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    sector_number integer NOT NULL,
    station_type text NOT NULL,
    level smallint DEFAULT 1 NOT NULL,
    shields integer DEFAULT 0 NOT NULL
);--> statement-breakpoint


--
-- Name: streaks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.streaks (
    user_id text NOT NULL,
    current integer DEFAULT 0 NOT NULL,
    longest integer DEFAULT 0 NOT NULL,
    last_action_day text,
    grace_used boolean DEFAULT false NOT NULL,
    milestones_claimed jsonb DEFAULT '[]'::jsonb NOT NULL
);--> statement-breakpoint


--
-- Name: trading_posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trading_posts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    planet_id uuid NOT NULL,
    level integer DEFAULT 1 NOT NULL,
    stock jsonb DEFAULT '{}'::jsonb NOT NULL,
    accrued_credits integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: user_awards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_awards (
    user_id text NOT NULL,
    award_id text NOT NULL,
    season_id text,
    earned_at timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id text NOT NULL,
    email text,
    display_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone,
    last_platform text,
    last_app_version text,
    last_ip text,
    last_geo_city text,
    last_geo_region text,
    last_geo_country text,
    lifetime_stats jsonb DEFAULT '{}'::jsonb NOT NULL,
    fcm_tokens jsonb DEFAULT '[]'::jsonb NOT NULL,
    notification_prefs jsonb DEFAULT '{}'::jsonb NOT NULL,
    push_settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    display_name_changed_at timestamp with time zone,
    ui_layout jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT users_ui_layout_object CHECK ((jsonb_typeof(ui_layout) = 'object'::text))
);--> statement-breakpoint


--
-- Name: wormholes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wormholes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    galaxy_id text NOT NULL,
    name text,
    from_sector integer NOT NULL,
    to_sector integer NOT NULL,
    bidirectional boolean DEFAULT true NOT NULL,
    stable boolean DEFAULT true NOT NULL,
    uses_remaining integer,
    built_by_player_id uuid
);--> statement-breakpoint


--
-- Name: xp_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.xp_daily (
    galaxy_id text NOT NULL,
    player_id uuid NOT NULL,
    day date NOT NULL,
    source text NOT NULL,
    gained bigint DEFAULT 0 NOT NULL,
    awards integer DEFAULT 0 NOT NULL,
    CONSTRAINT xp_daily_awards_nonneg CHECK ((awards >= 0)),
    CONSTRAINT xp_daily_gained_nonneg CHECK ((gained >= 0)),
    CONSTRAINT xp_daily_source_enum CHECK ((source = ANY (ARRAY['exploration'::text, 'trade'::text, 'combat'::text, 'missions'::text, 'landmarks'::text, 'goals'::text, 'planets'::text])))
);--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_broadcast_dismissals ALTER COLUMN id SET DEFAULT nextval('public.admin_broadcast_dismissals_id_seq'::regclass);--> statement-breakpoint


--
-- Name: audit_log id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log ALTER COLUMN id SET DEFAULT nextval('public.audit_log_id_seq'::regclass);--> statement-breakpoint


--
-- Name: chat_silences id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_silences ALTER COLUMN id SET DEFAULT nextval('public.chat_silences_id_seq'::regclass);--> statement-breakpoint


--
-- Name: comms_mentions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_mentions ALTER COLUMN id SET DEFAULT nextval('public.comms_mentions_id_seq'::regclass);--> statement-breakpoint


--
-- Name: corp_ledger id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger ALTER COLUMN id SET DEFAULT nextval('public.corp_ledger_id_seq'::regclass);--> statement-breakpoint


--
-- Name: corp_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_messages ALTER COLUMN id SET DEFAULT nextval('public.corp_messages_id_seq'::regclass);--> statement-breakpoint


--
-- Name: feed_reactions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_reactions ALTER COLUMN id SET DEFAULT nextval('public.feed_reactions_id_seq'::regclass);--> statement-breakpoint


--
-- Name: galaxy_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_messages ALTER COLUMN id SET DEFAULT nextval('public.galaxy_messages_id_seq'::regclass);--> statement-breakpoint


--
-- Name: game_log id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.game_log ALTER COLUMN id SET DEFAULT nextval('public.game_log_id_seq'::regclass);--> statement-breakpoint


--
-- Name: hail_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hail_messages ALTER COLUMN id SET DEFAULT nextval('public.hail_messages_id_seq'::regclass);--> statement-breakpoint


--
-- Name: hails id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hails ALTER COLUMN id SET DEFAULT nextval('public.hails_id_seq'::regclass);--> statement-breakpoint


--
-- Name: moderation_reports id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.moderation_reports ALTER COLUMN id SET DEFAULT nextval('public.moderation_reports_id_seq'::regclass);--> statement-breakpoint


--
-- Name: outbox_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_events ALTER COLUMN id SET DEFAULT nextval('public.outbox_events_id_seq'::regclass);--> statement-breakpoint


--
-- Name: push_sends id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_sends ALTER COLUMN id SET DEFAULT nextval('public.push_sends_id_seq'::regclass);--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals admin_broadcast_dismissals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_broadcast_dismissals
    ADD CONSTRAINT admin_broadcast_dismissals_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: admin_broadcasts admin_broadcasts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_broadcasts
    ADD CONSTRAINT admin_broadcasts_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: admin_mail admin_mail_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_mail
    ADD CONSTRAINT admin_mail_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: admin_users admin_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_pkey PRIMARY KEY (user_id);--> statement-breakpoint


--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: auth_reset_codes auth_reset_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_reset_codes
    ADD CONSTRAINT auth_reset_codes_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: auth_sessions auth_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_sessions
    ADD CONSTRAINT auth_sessions_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: ban_evasion_review ban_evasion_review_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ban_evasion_review
    ADD CONSTRAINT ban_evasion_review_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: bank_bonds bank_bonds_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_bonds
    ADD CONSTRAINT bank_bonds_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: bank_pool bank_pool_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_pool
    ADD CONSTRAINT bank_pool_pkey PRIMARY KEY (galaxy_id);--> statement-breakpoint


--
-- Name: bans bans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bans
    ADD CONSTRAINT bans_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: bounties bounties_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bounties
    ADD CONSTRAINT bounties_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: bounty_claims bounty_claims_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bounty_claims
    ADD CONSTRAINT bounty_claims_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: chat_silences chat_silences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_silences
    ADD CONSTRAINT chat_silences_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: combat_logs combat_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.combat_logs
    ADD CONSTRAINT combat_logs_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: comms_mentions comms_mentions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_mentions
    ADD CONSTRAINT comms_mentions_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: comms_reads comms_reads_player_id_channel_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_reads
    ADD CONSTRAINT comms_reads_player_id_channel_pk PRIMARY KEY (player_id, channel);--> statement-breakpoint


--
-- Name: corp_invites corp_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_invites
    ADD CONSTRAINT corp_invites_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: corp_ledger corp_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger
    ADD CONSTRAINT corp_ledger_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: corp_messages corp_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_messages
    ADD CONSTRAINT corp_messages_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: corps corps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corps
    ADD CONSTRAINT corps_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: credit_ledger_daily credit_ledger_daily_galaxy_id_day_category_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_ledger_daily
    ADD CONSTRAINT credit_ledger_daily_galaxy_id_day_category_pk PRIMARY KEY (galaxy_id, day, category);--> statement-breakpoint


--
-- Name: deployables deployables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployables
    ADD CONSTRAINT deployables_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: devices devices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devices
    ADD CONSTRAINT devices_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: dominion_accruals dominion_accruals_galaxy_id_player_id_boundary_at_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dominion_accruals
    ADD CONSTRAINT dominion_accruals_galaxy_id_player_id_boundary_at_pk PRIMARY KEY (galaxy_id, player_id, boundary_at);--> statement-breakpoint


--
-- Name: epic_recommissions epic_recommissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.epic_recommissions
    ADD CONSTRAINT epic_recommissions_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: feature_flags feature_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feature_flags
    ADD CONSTRAINT feature_flags_pkey PRIMARY KEY (key);--> statement-breakpoint


--
-- Name: feed_messages feed_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_messages
    ADD CONSTRAINT feed_messages_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: feed_pins feed_pins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_pins
    ADD CONSTRAINT feed_pins_pkey PRIMARY KEY (event_id);--> statement-breakpoint


--
-- Name: feed_reactions feed_reactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_reactions
    ADD CONSTRAINT feed_reactions_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: feedback feedback_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feedback
    ADD CONSTRAINT feedback_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: fleets fleets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: galaxies galaxies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxies
    ADD CONSTRAINT galaxies_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: galaxy_messages galaxy_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_messages
    ADD CONSTRAINT galaxy_messages_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: galaxy_passes galaxy_passes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_passes
    ADD CONSTRAINT galaxy_passes_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: game_config game_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.game_config
    ADD CONSTRAINT game_config_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: game_log game_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.game_log
    ADD CONSTRAINT game_log_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: hail_messages hail_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hail_messages
    ADD CONSTRAINT hail_messages_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: hails hails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hails
    ADD CONSTRAINT hails_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: hazards hazards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hazards
    ADD CONSTRAINT hazards_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: informants informants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.informants
    ADD CONSTRAINT informants_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: landmarks landmarks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.landmarks
    ADD CONSTRAINT landmarks_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: limpets limpets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.limpets
    ADD CONSTRAINT limpets_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: local_accounts local_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.local_accounts
    ADD CONSTRAINT local_accounts_pkey PRIMARY KEY (uid);--> statement-breakpoint


--
-- Name: merc_contracts merc_contracts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.merc_contracts
    ADD CONSTRAINT merc_contracts_pkey PRIMARY KEY (player_id);--> statement-breakpoint


--
-- Name: moderation_reports moderation_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.moderation_reports
    ADD CONSTRAINT moderation_reports_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: nav_beacons nav_beacons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.nav_beacons
    ADD CONSTRAINT nav_beacons_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: npc_encounter_daily npc_encounter_daily_galaxy_id_player_id_day_outcome_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.npc_encounter_daily
    ADD CONSTRAINT npc_encounter_daily_galaxy_id_player_id_day_outcome_pk PRIMARY KEY (galaxy_id, player_id, day, outcome);--> statement-breakpoint


--
-- Name: npcs npcs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.npcs
    ADD CONSTRAINT npcs_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: outbox_events outbox_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_events
    ADD CONSTRAINT outbox_events_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: pending_combat pending_combat_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_combat
    ADD CONSTRAINT pending_combat_pkey PRIMARY KEY (player_id);--> statement-breakpoint


--
-- Name: planets planets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.planets
    ADD CONSTRAINT planets_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: player_blocks player_blocks_player_id_blocked_player_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_blocks
    ADD CONSTRAINT player_blocks_player_id_blocked_player_id_pk PRIMARY KEY (player_id, blocked_player_id);--> statement-breakpoint


--
-- Name: player_insignia player_insignia_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_insignia
    ADD CONSTRAINT player_insignia_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: player_luxuries player_luxuries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_luxuries
    ADD CONSTRAINT player_luxuries_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: player_sessions player_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sessions
    ADD CONSTRAINT player_sessions_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: player_sightings player_sightings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sightings
    ADD CONSTRAINT player_sightings_pkey PRIMARY KEY (player_id);--> statement-breakpoint


--
-- Name: players players_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.players
    ADD CONSTRAINT players_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: pooled_ships pooled_ships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pooled_ships
    ADD CONSTRAINT pooled_ships_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: port_stakes port_stakes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_stakes
    ADD CONSTRAINT port_stakes_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: ports ports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ports
    ADD CONSTRAINT ports_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: presence_sessions presence_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.presence_sessions
    ADD CONSTRAINT presence_sessions_pkey PRIMARY KEY (player_id);--> statement-breakpoint


--
-- Name: push_sends push_sends_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_sends
    ADD CONSTRAINT push_sends_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: push_tokens push_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_tokens
    ADD CONSTRAINT push_tokens_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: season_summaries season_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_summaries
    ADD CONSTRAINT season_summaries_pkey PRIMARY KEY (season_id);--> statement-breakpoint


--
-- Name: seasons seasons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seasons
    ADD CONSTRAINT seasons_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: sector_chart sector_chart_player_id_sector_number_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_chart
    ADD CONSTRAINT sector_chart_player_id_sector_number_pk PRIMARY KEY (player_id, sector_number);--> statement-breakpoint


--
-- Name: sector_watch_alerts sector_watch_alerts_owner_player_id_sector_number_entrant_playe; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_watch_alerts
    ADD CONSTRAINT sector_watch_alerts_owner_player_id_sector_number_entrant_playe PRIMARY KEY (owner_player_id, sector_number, entrant_player_id);--> statement-breakpoint


--
-- Name: sectors sectors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sectors
    ADD CONSTRAINT sectors_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: setup_code setup_code_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_code
    ADD CONSTRAINT setup_code_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: ships ships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: stations stations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stations
    ADD CONSTRAINT stations_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: streaks streaks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.streaks
    ADD CONSTRAINT streaks_pkey PRIMARY KEY (user_id);--> statement-breakpoint


--
-- Name: trading_posts trading_posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_posts
    ADD CONSTRAINT trading_posts_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: wormholes wormholes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wormholes
    ADD CONSTRAINT wormholes_pkey PRIMARY KEY (id);--> statement-breakpoint


--
-- Name: xp_daily xp_daily_galaxy_id_player_id_day_source_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.xp_daily
    ADD CONSTRAINT xp_daily_galaxy_id_player_id_day_source_pk PRIMARY KEY (galaxy_id, player_id, day, source);--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals_mine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_broadcast_dismissals_mine ON public.admin_broadcast_dismissals USING btree (user_id, broadcast_id);--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals_once; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX admin_broadcast_dismissals_once ON public.admin_broadcast_dismissals USING btree (broadcast_id, user_id);--> statement-breakpoint


--
-- Name: admin_broadcasts_live; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_broadcasts_live ON public.admin_broadcasts USING btree (galaxy_id, revoked_at, expires_at);--> statement-breakpoint


--
-- Name: admin_broadcasts_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_broadcasts_recent ON public.admin_broadcasts USING btree (created_at);--> statement-breakpoint


--
-- Name: admin_mail_blast; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_mail_blast ON public.admin_mail USING btree (broadcast_key);--> statement-breakpoint


--
-- Name: admin_mail_inbox; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_mail_inbox ON public.admin_mail USING btree (to_user_id, deleted_at, created_at);--> statement-breakpoint


--
-- Name: audit_actor_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_actor_time ON public.audit_log USING btree (actor_user_id, occurred_at);--> statement-breakpoint


--
-- Name: auth_reset_codes_one_open_per_account; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX auth_reset_codes_one_open_per_account ON public.auth_reset_codes USING btree (uid) WHERE (used_at IS NULL);--> statement-breakpoint


--
-- Name: auth_sessions_refresh_token_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX auth_sessions_refresh_token_hash ON public.auth_sessions USING btree (refresh_token_hash);--> statement-breakpoint


--
-- Name: auth_sessions_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_sessions_uid ON public.auth_sessions USING btree (uid);--> statement-breakpoint


--
-- Name: bank_bonds_galaxy_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bank_bonds_galaxy_status ON public.bank_bonds USING btree (galaxy_id, status, matures_at);--> statement-breakpoint


--
-- Name: bank_bonds_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bank_bonds_player ON public.bank_bonds USING btree (player_id, status);--> statement-breakpoint


--
-- Name: bans_scope_value; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bans_scope_value ON public.bans USING btree (scope, value);--> statement-breakpoint


--
-- Name: beacon_one_per_player_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX beacon_one_per_player_sector ON public.nav_beacons USING btree (player_id, galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: beacons_by_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX beacons_by_sector ON public.nav_beacons USING btree (galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: bounties_faction_live; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX bounties_faction_live ON public.bounties USING btree (galaxy_id, target_player_id, source) WHERE ((status = 'active'::text) AND (source <> 'player'::text));--> statement-breakpoint


--
-- Name: bounties_galaxy_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bounties_galaxy_status ON public.bounties USING btree (galaxy_id, status);--> statement-breakpoint


--
-- Name: bounties_target; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bounties_target ON public.bounties USING btree (target_player_id, status);--> statement-breakpoint


--
-- Name: bounty_claims_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bounty_claims_galaxy ON public.bounty_claims USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: bounty_claims_hunter_open; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bounty_claims_hunter_open ON public.bounty_claims USING btree (hunter_player_id, faction) WHERE (redeemed_at IS NULL);--> statement-breakpoint


--
-- Name: cargo_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX cargo_pk ON public.ship_cargo USING btree (ship_id, commodity, contraband);--> statement-breakpoint


--
-- Name: chat_silences_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_silences_active ON public.chat_silences USING btree (player_id, until);--> statement-breakpoint


--
-- Name: chat_silences_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_silences_galaxy ON public.chat_silences USING btree (galaxy_id, until);--> statement-breakpoint


--
-- Name: combat_galaxy_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX combat_galaxy_time ON public.combat_logs USING btree (galaxy_id, occurred_at);--> statement-breakpoint


--
-- Name: comms_mentions_message; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX comms_mentions_message ON public.comms_mentions USING btree (message_id);--> statement-breakpoint


--
-- Name: comms_mentions_unseen; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX comms_mentions_unseen ON public.comms_mentions USING btree (player_id, seen_at);--> statement-breakpoint


--
-- Name: config_active_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX config_active_unique ON public.game_config USING btree (scope, key) WHERE (active = true);--> statement-breakpoint


--
-- Name: config_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX config_key ON public.game_config USING btree (key);--> statement-breakpoint


--
-- Name: corp_invites_live; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX corp_invites_live ON public.corp_invites USING btree (corp_id, player_id, kind) WHERE (status = 'pending'::text);--> statement-breakpoint


--
-- Name: corp_invites_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX corp_invites_player ON public.corp_invites USING btree (player_id);--> statement-breakpoint


--
-- Name: corp_ledger_feed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX corp_ledger_feed ON public.corp_ledger USING btree (corp_id, id);--> statement-breakpoint


--
-- Name: corp_members_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX corp_members_pk ON public.corp_members USING btree (corp_id, player_id);--> statement-breakpoint


--
-- Name: corp_messages_channel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX corp_messages_channel ON public.corp_messages USING btree (corp_id, id);--> statement-breakpoint


--
-- Name: corps_galaxy_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX corps_galaxy_name ON public.corps USING btree (galaxy_id, lower(name));--> statement-breakpoint


--
-- Name: deployables_galaxy_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX deployables_galaxy_sector ON public.deployables USING btree (galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: devices_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX devices_key ON public.devices USING btree (device_key);--> statement-breakpoint


--
-- Name: devices_user_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX devices_user_key ON public.devices USING btree (user_id, device_key);--> statement-breakpoint


--
-- Name: dominion_accruals_galaxy_boundary; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX dominion_accruals_galaxy_boundary ON public.dominion_accruals USING btree (galaxy_id, boundary_at);--> statement-breakpoint


--
-- Name: epic_recommissions_once; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX epic_recommissions_once ON public.epic_recommissions USING btree (player_id, goal_id);--> statement-breakpoint


--
-- Name: events_galaxy_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_galaxy_status ON public.events USING btree (galaxy_id, status);--> statement-breakpoint


--
-- Name: feed_galaxy_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feed_galaxy_time ON public.feed_messages USING btree (galaxy_id, created_at);--> statement-breakpoint


--
-- Name: feed_pins_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feed_pins_galaxy ON public.feed_pins USING btree (galaxy_id, pinned_at);--> statement-breakpoint


--
-- Name: feed_reactions_by_event; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feed_reactions_by_event ON public.feed_reactions USING btree (event_id);--> statement-breakpoint


--
-- Name: feed_reactions_mine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feed_reactions_mine ON public.feed_reactions USING btree (player_id, event_id);--> statement-breakpoint


--
-- Name: feed_reactions_one_per_player_type; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX feed_reactions_one_per_player_type ON public.feed_reactions USING btree (event_id, player_id, reaction_type);--> statement-breakpoint


--
-- Name: feedback_status_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feedback_status_time ON public.feedback USING btree (status, created_at);--> statement-breakpoint


--
-- Name: feedback_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX feedback_user ON public.feedback USING btree (user_id);--> statement-breakpoint


--
-- Name: fleet_members_one; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fleet_members_one ON public.fleet_members USING btree (player_id);--> statement-breakpoint


--
-- Name: fleet_members_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fleet_members_pk ON public.fleet_members USING btree (fleet_id, player_id);--> statement-breakpoint


--
-- Name: fleets_leader; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fleets_leader ON public.fleets USING btree (leader_player_id);--> statement-breakpoint


--
-- Name: galaxy_messages_channel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX galaxy_messages_channel ON public.galaxy_messages USING btree (galaxy_id, id);--> statement-breakpoint


--
-- Name: galaxy_ticks_boundary; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX galaxy_ticks_boundary ON public.galaxy_ticks USING btree (galaxy_id, kind, boundary_at);--> statement-breakpoint


--
-- Name: game_log_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX game_log_action ON public.game_log USING btree (galaxy_id, action, id);--> statement-breakpoint


--
-- Name: game_log_player_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX game_log_player_time ON public.game_log USING btree (galaxy_id, player_id, id);--> statement-breakpoint


--
-- Name: game_log_sector_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX game_log_sector_time ON public.game_log USING btree (galaxy_id, sector_number, id);--> statement-breakpoint


--
-- Name: game_log_target_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX game_log_target_time ON public.game_log USING btree (galaxy_id, target_kind, target_id, id);--> statement-breakpoint


--
-- Name: game_log_user_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX game_log_user_time ON public.game_log USING btree (user_id, id);--> statement-breakpoint


--
-- Name: hail_messages_author; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hail_messages_author ON public.hail_messages USING btree (author_player_id, created_at);--> statement-breakpoint


--
-- Name: hail_messages_thread; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hail_messages_thread ON public.hail_messages USING btree (hail_id, id);--> statement-breakpoint


--
-- Name: hails_by_a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hails_by_a ON public.hails USING btree (player_a_id, last_message_at);--> statement-breakpoint


--
-- Name: hails_by_b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hails_by_b ON public.hails USING btree (player_b_id, last_message_at);--> statement-breakpoint


--
-- Name: hails_pair; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX hails_pair ON public.hails USING btree (galaxy_id, player_a_id, player_b_id);--> statement-breakpoint


--
-- Name: hazards_galaxy_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hazards_galaxy_sector ON public.hazards USING btree (galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: informants_galaxy_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX informants_galaxy_sector ON public.informants USING btree (galaxy_id, sector_number, expires_at);--> statement-breakpoint


--
-- Name: informants_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX informants_owner ON public.informants USING btree (owner_player_id, expires_at);--> statement-breakpoint


--
-- Name: landmarks_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX landmarks_galaxy ON public.landmarks USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: limpets_one_per_owner_ship; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX limpets_one_per_owner_ship ON public.limpets USING btree (owner_player_id, target_ship_id) WHERE (state = 'attached'::text);--> statement-breakpoint


--
-- Name: limpets_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX limpets_owner ON public.limpets USING btree (galaxy_id, owner_player_id);--> statement-breakpoint


--
-- Name: limpets_planted_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX limpets_planted_sector ON public.limpets USING btree (galaxy_id, planted_sector) WHERE (state = 'planted'::text);--> statement-breakpoint


--
-- Name: limpets_target_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX limpets_target_player ON public.limpets USING btree (target_player_id) WHERE (state = 'attached'::text);--> statement-breakpoint


--
-- Name: limpets_target_ship; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX limpets_target_ship ON public.limpets USING btree (target_ship_id) WHERE (state = 'attached'::text);--> statement-breakpoint


--
-- Name: links_from; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX links_from ON public.sector_links USING btree (galaxy_id, from_sector);--> statement-breakpoint


--
-- Name: links_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX links_unique ON public.sector_links USING btree (galaxy_id, from_sector, to_sector);--> statement-breakpoint


--
-- Name: local_accounts_login_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX local_accounts_login_name ON public.local_accounts USING btree (login_name);--> statement-breakpoint


--
-- Name: local_accounts_token_not_before; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX local_accounts_token_not_before ON public.local_accounts USING btree (token_not_before) WHERE (token_not_before IS NOT NULL);--> statement-breakpoint


--
-- Name: merc_contracts_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX merc_contracts_galaxy ON public.merc_contracts USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: moderation_reports_announcement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX moderation_reports_announcement ON public.moderation_reports USING btree (outbox_event_id);--> statement-breakpoint


--
-- Name: moderation_reports_galaxy_message; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX moderation_reports_galaxy_message ON public.moderation_reports USING btree (galaxy_message_id);--> statement-breakpoint


--
-- Name: moderation_reports_hail_message; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX moderation_reports_hail_message ON public.moderation_reports USING btree (hail_message_id);--> statement-breakpoint


--
-- Name: moderation_reports_one_per_reporter; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX moderation_reports_one_per_reporter ON public.moderation_reports USING btree (outbox_event_id, reporter_player_id) WHERE (outbox_event_id IS NOT NULL);--> statement-breakpoint


--
-- Name: moderation_reports_one_per_reporter_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX moderation_reports_one_per_reporter_galaxy ON public.moderation_reports USING btree (galaxy_message_id, reporter_player_id) WHERE (galaxy_message_id IS NOT NULL);--> statement-breakpoint


--
-- Name: moderation_reports_one_per_reporter_hail; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX moderation_reports_one_per_reporter_hail ON public.moderation_reports USING btree (hail_message_id, reporter_player_id) WHERE (hail_message_id IS NOT NULL);--> statement-breakpoint


--
-- Name: moderation_reports_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX moderation_reports_queue ON public.moderation_reports USING btree (status, id);--> statement-breakpoint


--
-- Name: npc_encounter_daily_galaxy_day; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX npc_encounter_daily_galaxy_day ON public.npc_encounter_daily USING btree (galaxy_id, day);--> statement-breakpoint


--
-- Name: npc_trade_ledger_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX npc_trade_ledger_pk ON public.npc_trade_ledger USING btree (npc_id, player_id);--> statement-breakpoint


--
-- Name: npcs_galaxy_alive; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX npcs_galaxy_alive ON public.npcs USING btree (galaxy_id, alive);--> statement-breakpoint


--
-- Name: outbox_type_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outbox_type_time ON public.outbox_events USING btree (event_type, created_at);--> statement-breakpoint


--
-- Name: outbox_unprocessed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outbox_unprocessed ON public.outbox_events USING btree (processed_at);--> statement-breakpoint


--
-- Name: passes_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX passes_galaxy ON public.galaxy_passes USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: pep_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX pep_pk ON public.player_event_progress USING btree (event_id, player_id);--> statement-breakpoint


--
-- Name: pep_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pep_player ON public.player_event_progress USING btree (player_id);--> statement-breakpoint


--
-- Name: planets_galaxy_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX planets_galaxy_sector ON public.planets USING btree (galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: planets_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX planets_owner ON public.planets USING btree (owner_player_id);--> statement-breakpoint


--
-- Name: player_blocks_reverse; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX player_blocks_reverse ON public.player_blocks USING btree (blocked_player_id);--> statement-breakpoint


--
-- Name: player_goals_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX player_goals_pk ON public.player_goals USING btree (player_id, goal_id);--> statement-breakpoint


--
-- Name: player_insignia_once; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX player_insignia_once ON public.player_insignia USING btree (player_id, insignia_key);--> statement-breakpoint


--
-- Name: player_insignia_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX player_insignia_player ON public.player_insignia USING btree (player_id);--> statement-breakpoint


--
-- Name: player_items_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX player_items_pk ON public.player_items USING btree (player_id, item_id);--> statement-breakpoint


--
-- Name: player_luxuries_one_bay; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX player_luxuries_one_bay ON public.player_luxuries USING btree (player_id) WHERE (item_key = 'hull_swap_bay'::text);--> statement-breakpoint


--
-- Name: player_luxuries_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX player_luxuries_player ON public.player_luxuries USING btree (player_id, item_key);--> statement-breakpoint


--
-- Name: players_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX players_galaxy ON public.players USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: players_handle_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX players_handle_active ON public.players USING btree (galaxy_id, lower(handle)) WHERE (left_at IS NULL);--> statement-breakpoint


--
-- Name: players_handle_trgm; Type: INDEX; Schema: public; Owner: -
--

DO $$
BEGIN
  CREATE INDEX players_handle_trgm ON public.players USING gin (handle public.gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable; skipping trigram index';
END $$;--> statement-breakpoint


--
-- Name: players_one_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX players_one_active ON public.players USING btree (user_id) WHERE (left_at IS NULL);--> statement-breakpoint


--
-- Name: players_user_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX players_user_galaxy ON public.players USING btree (user_id, galaxy_id);--> statement-breakpoint


--
-- Name: pooled_ships_planet; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pooled_ships_planet ON public.pooled_ships USING btree (planet_id);--> statement-breakpoint


--
-- Name: port_attacks_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX port_attacks_pk ON public.port_attacks USING btree (port_id, player_id);--> statement-breakpoint


--
-- Name: port_stakes_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX port_stakes_galaxy ON public.port_stakes USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: port_stakes_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX port_stakes_player ON public.port_stakes USING btree (player_id);--> statement-breakpoint


--
-- Name: port_stakes_port_player; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX port_stakes_port_player ON public.port_stakes USING btree (port_id, player_id);--> statement-breakpoint


--
-- Name: port_stock_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX port_stock_pk ON public.port_stock USING btree (port_id, commodity);--> statement-breakpoint


--
-- Name: ports_galaxy_sector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ports_galaxy_sector ON public.ports USING btree (galaxy_id, sector_number);--> statement-breakpoint


--
-- Name: presence_by_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX presence_by_galaxy ON public.presence_sessions USING btree (galaxy_id, last_seen_at);--> statement-breakpoint


--
-- Name: push_sends_user_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX push_sends_user_time ON public.push_sends USING btree (user_id, sent_at);--> statement-breakpoint


--
-- Name: push_tokens_token; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX push_tokens_token ON public.push_tokens USING btree (token);--> statement-breakpoint


--
-- Name: push_tokens_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX push_tokens_user ON public.push_tokens USING btree (user_id);--> statement-breakpoint


--
-- Name: season_warnings_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX season_warnings_pk ON public.season_warnings USING btree (season_id, threshold_key);--> statement-breakpoint


--
-- Name: sector_chart_player_seen; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sector_chart_player_seen ON public.sector_chart USING btree (player_id, seen_at);--> statement-breakpoint


--
-- Name: sector_visits_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX sector_visits_pk ON public.sector_visits USING btree (player_id, sector_number);--> statement-breakpoint


--
-- Name: sectors_galaxy_number; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX sectors_galaxy_number ON public.sectors USING btree (galaxy_id, number);--> statement-breakpoint


--
-- Name: sectors_galaxy_region; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sectors_galaxy_region ON public.sectors USING btree (galaxy_id, region);--> statement-breakpoint


--
-- Name: sessions_ip; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_ip ON public.player_sessions USING btree (ip);--> statement-breakpoint


--
-- Name: sessions_started; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_started ON public.player_sessions USING btree (started_at);--> statement-breakpoint


--
-- Name: sessions_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_user ON public.player_sessions USING btree (user_id);--> statement-breakpoint


--
-- Name: ships_one_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX ships_one_active ON public.ships USING btree (player_id) WHERE (active = true);--> statement-breakpoint


--
-- Name: ships_player; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ships_player ON public.ships USING btree (player_id);--> statement-breakpoint


--
-- Name: tp_by_galaxy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tp_by_galaxy ON public.trading_posts USING btree (galaxy_id);--> statement-breakpoint


--
-- Name: tp_one_per_planet; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tp_one_per_planet ON public.trading_posts USING btree (planet_id);--> statement-breakpoint


--
-- Name: user_awards_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX user_awards_pk ON public.user_awards USING btree (user_id, award_id);--> statement-breakpoint


--
-- Name: xp_daily_galaxy_day; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX xp_daily_galaxy_day ON public.xp_daily USING btree (galaxy_id, day);--> statement-breakpoint


--
-- Name: bans bans_notify_revocation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bans_notify_revocation AFTER INSERT OR UPDATE ON public.bans FOR EACH ROW EXECUTE FUNCTION public.bbs_notify_ban_revocation();--> statement-breakpoint


--
-- Name: sector_chart sector_chart_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER sector_chart_touch BEFORE UPDATE ON public.sector_chart FOR EACH ROW EXECUTE FUNCTION public.bbs_sector_chart_touch();--> statement-breakpoint


--
-- Name: admin_broadcast_dismissals admin_broadcast_dismissals_broadcast_id_admin_broadcasts_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_broadcast_dismissals
    ADD CONSTRAINT admin_broadcast_dismissals_broadcast_id_admin_broadcasts_id_fk FOREIGN KEY (broadcast_id) REFERENCES public.admin_broadcasts(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: admin_broadcasts admin_broadcasts_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_broadcasts
    ADD CONSTRAINT admin_broadcasts_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: admin_users admin_users_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);--> statement-breakpoint


--
-- Name: auth_reset_codes auth_reset_codes_uid_local_accounts_uid_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_reset_codes
    ADD CONSTRAINT auth_reset_codes_uid_local_accounts_uid_fk FOREIGN KEY (uid) REFERENCES public.local_accounts(uid) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: auth_sessions auth_sessions_uid_local_accounts_uid_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_sessions
    ADD CONSTRAINT auth_sessions_uid_local_accounts_uid_fk FOREIGN KEY (uid) REFERENCES public.local_accounts(uid) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: ban_evasion_review ban_evasion_review_matched_ban_id_bans_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ban_evasion_review
    ADD CONSTRAINT ban_evasion_review_matched_ban_id_bans_id_fk FOREIGN KEY (matched_ban_id) REFERENCES public.bans(id);--> statement-breakpoint


--
-- Name: ban_evasion_review ban_evasion_review_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ban_evasion_review
    ADD CONSTRAINT ban_evasion_review_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);--> statement-breakpoint


--
-- Name: bank_bonds bank_bonds_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_bonds
    ADD CONSTRAINT bank_bonds_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: bank_bonds bank_bonds_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_bonds
    ADD CONSTRAINT bank_bonds_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: bank_pool bank_pool_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_pool
    ADD CONSTRAINT bank_pool_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: bounties bounties_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bounties
    ADD CONSTRAINT bounties_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: bounty_claims bounty_claims_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bounty_claims
    ADD CONSTRAINT bounty_claims_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: chat_silences chat_silences_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_silences
    ADD CONSTRAINT chat_silences_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: chat_silences chat_silences_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_silences
    ADD CONSTRAINT chat_silences_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: comms_mentions comms_mentions_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_mentions
    ADD CONSTRAINT comms_mentions_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: comms_mentions comms_mentions_message_id_galaxy_messages_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_mentions
    ADD CONSTRAINT comms_mentions_message_id_galaxy_messages_id_fk FOREIGN KEY (message_id) REFERENCES public.galaxy_messages(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: comms_mentions comms_mentions_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_mentions
    ADD CONSTRAINT comms_mentions_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: comms_reads comms_reads_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comms_reads
    ADD CONSTRAINT comms_reads_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_invites corp_invites_corp_id_corps_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_invites
    ADD CONSTRAINT corp_invites_corp_id_corps_id_fk FOREIGN KEY (corp_id) REFERENCES public.corps(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_invites corp_invites_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_invites
    ADD CONSTRAINT corp_invites_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_ledger corp_ledger_actor_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger
    ADD CONSTRAINT corp_ledger_actor_player_id_players_id_fk FOREIGN KEY (actor_player_id) REFERENCES public.players(id) ON DELETE SET NULL;--> statement-breakpoint


--
-- Name: corp_ledger corp_ledger_corp_id_corps_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger
    ADD CONSTRAINT corp_ledger_corp_id_corps_id_fk FOREIGN KEY (corp_id) REFERENCES public.corps(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_ledger corp_ledger_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger
    ADD CONSTRAINT corp_ledger_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_ledger corp_ledger_target_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_ledger
    ADD CONSTRAINT corp_ledger_target_player_id_players_id_fk FOREIGN KEY (target_player_id) REFERENCES public.players(id) ON DELETE SET NULL;--> statement-breakpoint


--
-- Name: corp_members corp_members_corp_id_corps_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_members
    ADD CONSTRAINT corp_members_corp_id_corps_id_fk FOREIGN KEY (corp_id) REFERENCES public.corps(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_members corp_members_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_members
    ADD CONSTRAINT corp_members_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_messages corp_messages_corp_id_corps_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_messages
    ADD CONSTRAINT corp_messages_corp_id_corps_id_fk FOREIGN KEY (corp_id) REFERENCES public.corps(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_messages corp_messages_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_messages
    ADD CONSTRAINT corp_messages_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corp_messages corp_messages_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corp_messages
    ADD CONSTRAINT corp_messages_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: corps corps_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.corps
    ADD CONSTRAINT corps_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: credit_ledger_daily credit_ledger_daily_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_ledger_daily
    ADD CONSTRAINT credit_ledger_daily_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: deployables deployables_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployables
    ADD CONSTRAINT deployables_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: devices devices_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.devices
    ADD CONSTRAINT devices_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);--> statement-breakpoint


--
-- Name: dominion_accruals dominion_accruals_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dominion_accruals
    ADD CONSTRAINT dominion_accruals_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: dominion_accruals dominion_accruals_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dominion_accruals
    ADD CONSTRAINT dominion_accruals_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: epic_recommissions epic_recommissions_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.epic_recommissions
    ADD CONSTRAINT epic_recommissions_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: epic_recommissions epic_recommissions_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.epic_recommissions
    ADD CONSTRAINT epic_recommissions_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: events events_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: feed_pins feed_pins_event_id_outbox_events_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_pins
    ADD CONSTRAINT feed_pins_event_id_outbox_events_id_fk FOREIGN KEY (event_id) REFERENCES public.outbox_events(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: feed_reactions feed_reactions_event_id_outbox_events_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_reactions
    ADD CONSTRAINT feed_reactions_event_id_outbox_events_id_fk FOREIGN KEY (event_id) REFERENCES public.outbox_events(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: feed_reactions feed_reactions_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feed_reactions
    ADD CONSTRAINT feed_reactions_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: fleet_members fleet_members_fleet_id_fleets_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fleet_members
    ADD CONSTRAINT fleet_members_fleet_id_fleets_id_fk FOREIGN KEY (fleet_id) REFERENCES public.fleets(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: fleet_members fleet_members_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fleet_members
    ADD CONSTRAINT fleet_members_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: fleets fleets_corp_id_corps_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_corp_id_corps_id_fk FOREIGN KEY (corp_id) REFERENCES public.corps(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: fleets fleets_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: galaxy_messages galaxy_messages_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_messages
    ADD CONSTRAINT galaxy_messages_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: galaxy_messages galaxy_messages_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_messages
    ADD CONSTRAINT galaxy_messages_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: galaxy_passes galaxy_passes_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_passes
    ADD CONSTRAINT galaxy_passes_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: galaxy_ticks galaxy_ticks_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.galaxy_ticks
    ADD CONSTRAINT galaxy_ticks_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: game_log game_log_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.game_log
    ADD CONSTRAINT game_log_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hail_messages hail_messages_author_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hail_messages
    ADD CONSTRAINT hail_messages_author_player_id_players_id_fk FOREIGN KEY (author_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hail_messages hail_messages_hail_id_hails_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hail_messages
    ADD CONSTRAINT hail_messages_hail_id_hails_id_fk FOREIGN KEY (hail_id) REFERENCES public.hails(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hails hails_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hails
    ADD CONSTRAINT hails_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hails hails_player_a_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hails
    ADD CONSTRAINT hails_player_a_id_players_id_fk FOREIGN KEY (player_a_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hails hails_player_b_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hails
    ADD CONSTRAINT hails_player_b_id_players_id_fk FOREIGN KEY (player_b_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: hazards hazards_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hazards
    ADD CONSTRAINT hazards_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: informants informants_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.informants
    ADD CONSTRAINT informants_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: informants informants_owner_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.informants
    ADD CONSTRAINT informants_owner_player_id_players_id_fk FOREIGN KEY (owner_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: informants informants_target_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.informants
    ADD CONSTRAINT informants_target_player_id_players_id_fk FOREIGN KEY (target_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: landmarks landmarks_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.landmarks
    ADD CONSTRAINT landmarks_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: limpets limpets_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.limpets
    ADD CONSTRAINT limpets_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: limpets limpets_owner_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.limpets
    ADD CONSTRAINT limpets_owner_player_id_players_id_fk FOREIGN KEY (owner_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: limpets limpets_target_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.limpets
    ADD CONSTRAINT limpets_target_player_id_players_id_fk FOREIGN KEY (target_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: limpets limpets_target_ship_id_ships_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.limpets
    ADD CONSTRAINT limpets_target_ship_id_ships_id_fk FOREIGN KEY (target_ship_id) REFERENCES public.ships(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: merc_contracts merc_contracts_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.merc_contracts
    ADD CONSTRAINT merc_contracts_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: merc_contracts merc_contracts_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.merc_contracts
    ADD CONSTRAINT merc_contracts_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: moderation_reports moderation_reports_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.moderation_reports
    ADD CONSTRAINT moderation_reports_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: moderation_reports moderation_reports_reporter_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.moderation_reports
    ADD CONSTRAINT moderation_reports_reporter_player_id_players_id_fk FOREIGN KEY (reporter_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: nav_beacons nav_beacons_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.nav_beacons
    ADD CONSTRAINT nav_beacons_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: npc_encounter_daily npc_encounter_daily_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.npc_encounter_daily
    ADD CONSTRAINT npc_encounter_daily_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: npc_trade_ledger npc_trade_ledger_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.npc_trade_ledger
    ADD CONSTRAINT npc_trade_ledger_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: npcs npcs_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.npcs
    ADD CONSTRAINT npcs_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: pending_combat pending_combat_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_combat
    ADD CONSTRAINT pending_combat_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: planets planets_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.planets
    ADD CONSTRAINT planets_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_blocks player_blocks_blocked_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_blocks
    ADD CONSTRAINT player_blocks_blocked_player_id_players_id_fk FOREIGN KEY (blocked_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_blocks player_blocks_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_blocks
    ADD CONSTRAINT player_blocks_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_event_progress player_event_progress_event_id_events_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_event_progress
    ADD CONSTRAINT player_event_progress_event_id_events_id_fk FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_event_progress player_event_progress_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_event_progress
    ADD CONSTRAINT player_event_progress_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_goals player_goals_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_goals
    ADD CONSTRAINT player_goals_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_insignia player_insignia_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_insignia
    ADD CONSTRAINT player_insignia_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_insignia player_insignia_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_insignia
    ADD CONSTRAINT player_insignia_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_items player_items_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_items
    ADD CONSTRAINT player_items_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_luxuries player_luxuries_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_luxuries
    ADD CONSTRAINT player_luxuries_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_luxuries player_luxuries_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_luxuries
    ADD CONSTRAINT player_luxuries_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_luxuries player_luxuries_port_id_ports_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_luxuries
    ADD CONSTRAINT player_luxuries_port_id_ports_id_fk FOREIGN KEY (port_id) REFERENCES public.ports(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_sessions player_sessions_device_id_devices_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sessions
    ADD CONSTRAINT player_sessions_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES public.devices(id);--> statement-breakpoint


--
-- Name: player_sessions player_sessions_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sessions
    ADD CONSTRAINT player_sessions_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);--> statement-breakpoint


--
-- Name: player_sightings player_sightings_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sightings
    ADD CONSTRAINT player_sightings_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: player_sightings player_sightings_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.player_sightings
    ADD CONSTRAINT player_sightings_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: players players_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.players
    ADD CONSTRAINT players_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: players players_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.players
    ADD CONSTRAINT players_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);--> statement-breakpoint


--
-- Name: pooled_ships pooled_ships_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pooled_ships
    ADD CONSTRAINT pooled_ships_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: pooled_ships pooled_ships_planet_id_planets_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pooled_ships
    ADD CONSTRAINT pooled_ships_planet_id_planets_id_fk FOREIGN KEY (planet_id) REFERENCES public.planets(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: port_attacks port_attacks_port_id_ports_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_attacks
    ADD CONSTRAINT port_attacks_port_id_ports_id_fk FOREIGN KEY (port_id) REFERENCES public.ports(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: port_stakes port_stakes_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_stakes
    ADD CONSTRAINT port_stakes_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: port_stakes port_stakes_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_stakes
    ADD CONSTRAINT port_stakes_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: port_stakes port_stakes_port_id_ports_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_stakes
    ADD CONSTRAINT port_stakes_port_id_ports_id_fk FOREIGN KEY (port_id) REFERENCES public.ports(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: port_stock port_stock_port_id_ports_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_stock
    ADD CONSTRAINT port_stock_port_id_ports_id_fk FOREIGN KEY (port_id) REFERENCES public.ports(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: ports ports_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ports
    ADD CONSTRAINT ports_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: presence_sessions presence_sessions_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.presence_sessions
    ADD CONSTRAINT presence_sessions_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: presence_sessions presence_sessions_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.presence_sessions
    ADD CONSTRAINT presence_sessions_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: push_sends push_sends_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_sends
    ADD CONSTRAINT push_sends_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: push_tokens push_tokens_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_tokens
    ADD CONSTRAINT push_tokens_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: season_summaries season_summaries_season_id_seasons_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_summaries
    ADD CONSTRAINT season_summaries_season_id_seasons_id_fk FOREIGN KEY (season_id) REFERENCES public.seasons(id);--> statement-breakpoint


--
-- Name: season_warnings season_warnings_season_id_seasons_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.season_warnings
    ADD CONSTRAINT season_warnings_season_id_seasons_id_fk FOREIGN KEY (season_id) REFERENCES public.seasons(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: seasons seasons_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seasons
    ADD CONSTRAINT seasons_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id);--> statement-breakpoint


--
-- Name: sector_chart sector_chart_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_chart
    ADD CONSTRAINT sector_chart_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: sector_links sector_links_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_links
    ADD CONSTRAINT sector_links_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: sector_visits sector_visits_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_visits
    ADD CONSTRAINT sector_visits_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: sector_watch_alerts sector_watch_alerts_entrant_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_watch_alerts
    ADD CONSTRAINT sector_watch_alerts_entrant_player_id_players_id_fk FOREIGN KEY (entrant_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: sector_watch_alerts sector_watch_alerts_owner_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sector_watch_alerts
    ADD CONSTRAINT sector_watch_alerts_owner_player_id_players_id_fk FOREIGN KEY (owner_player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: sectors sectors_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sectors
    ADD CONSTRAINT sectors_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: ship_cargo ship_cargo_ship_id_ships_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ship_cargo
    ADD CONSTRAINT ship_cargo_ship_id_ships_id_fk FOREIGN KEY (ship_id) REFERENCES public.ships(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: ships ships_player_id_players_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_player_id_players_id_fk FOREIGN KEY (player_id) REFERENCES public.players(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: stations stations_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stations
    ADD CONSTRAINT stations_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: streaks streaks_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.streaks
    ADD CONSTRAINT streaks_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: trading_posts trading_posts_planet_id_planets_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_posts
    ADD CONSTRAINT trading_posts_planet_id_planets_id_fk FOREIGN KEY (planet_id) REFERENCES public.planets(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: user_awards user_awards_user_id_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_awards
    ADD CONSTRAINT user_awards_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: wormholes wormholes_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wormholes
    ADD CONSTRAINT wormholes_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
-- Name: xp_daily xp_daily_galaxy_id_galaxies_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.xp_daily
    ADD CONSTRAINT xp_daily_galaxy_id_galaxies_id_fk FOREIGN KEY (galaxy_id) REFERENCES public.galaxies(id) ON DELETE CASCADE;--> statement-breakpoint


--
--
