/**
 * Community Edition worker sinks. Public stats use PUBLIC_STATS_DIR file output;
 * cloud push and GCS bucket sinks are not included in Community Edition.
 */
export interface HostedSinkOptions {
  projectId?: string | undefined;
  bucket?: string | undefined;
  log?: (msg: string) => void;
}

export async function createFcmTransport(_opts?: HostedSinkOptions): Promise<null> {
  return null;
}

export function createPublicStatsSink(_opts?: HostedSinkOptions): null {
  return null;
}
