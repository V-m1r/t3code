import { type RepositoryIdentity, repositoryGroupingKeyOf } from "@t3tools/contracts/environment";

type Repository = Pick<RepositoryIdentity, "canonicalKey" | "origin">;

/** A token in a remote's address is this machine's. Another one signs in by itself. */
const withoutCredentials = (url: string) => {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
};

/** The address another machine clones a repository from. */
export const repositoryCloneUrl = (
  identity: Pick<RepositoryIdentity, "origin" | "locator">,
): string => withoutCredentials(identity.origin?.remoteUrl ?? identity.locator.remoteUrl);

/** Prefer the same fork, then a shared upstream. Active projects win over archived clones. */
export function projectsWithRepository<
  TProject extends {
    readonly repositoryIdentity?: Repository | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<TProject>, source: Repository): ReadonlyArray<TProject> {
  const group = repositoryGroupingKeyOf(source);
  const sameGroup = ({ repositoryIdentity }: TProject) =>
    repositoryIdentity != null && repositoryGroupingKeyOf(repositoryIdentity) === group;
  const matches = projects.filter(
    (project) =>
      sameGroup(project) || project.repositoryIdentity?.canonicalKey === source.canonicalKey,
  );
  const active = matches.filter((project) => project.archivedAt == null);
  const candidates = active.length > 0 ? active : matches;
  const grouped = candidates.filter(sameGroup);
  return grouped.length > 0 ? grouped : candidates;
}
