import { useSyncExternalStore } from 'react';
import { getSiteInfo, subscribeSiteInfo, type SiteInfo } from '../../services/siteInfo';

/**
 * What this BBS says about itself (services/siteInfo.ts), re-rendering when
 * the answer arrives. On the hosted game it is the unknown value for ever and
 * no request is made.
 */
export function useSiteInfo(): SiteInfo {
  return useSyncExternalStore(subscribeSiteInfo, getSiteInfo, getSiteInfo);
}
