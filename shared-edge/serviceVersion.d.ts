export interface ServiceBuildVersion {
  version: string;
  commitSha: string | null;
  buildTime: string | null;
}
export function serviceVersion(
  service: string,
  environment?: Record<string, string | undefined>,
): {
  service: string;
  version: ServiceBuildVersion | null;
};
