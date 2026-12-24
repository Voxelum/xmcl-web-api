declare module "geoip-country" {
  interface GeoIpResult {
    country?: string;
  }

  const geoip: {
    lookup(ip: string): GeoIpResult | null;
  };

  export default geoip;
}

declare module "semver" {
  export function gte(left: string, right: string): boolean;
  export function lt(left: string, right: string): boolean;
  export function valid(version: string): string | null;
  export function prerelease(version: string): Array<string | number> | null;
  export function rcompare(left: string, right: string): number;

  export class Range {
    constructor(range: string);
    test(version: string): boolean;
  }
}
