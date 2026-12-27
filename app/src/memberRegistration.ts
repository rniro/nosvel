import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "./navidrome.js";
import type { ProvisionInput, Provisioned } from "./provision.js";
import { registerMember } from "./registration.js";

export type MemberRegistrationDeps = {
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "createUser" | "createLibrary" | "assignLibrary">;
  provisioner: { provision(input: ProvisionInput): Promise<Provisioned> };
  libraryRoot: string;
  publicUrl: string;
  cloudStorage?: boolean;
  reportError(scope: string, err: unknown): void;
};

export function createMemberRegistration(deps: MemberRegistrationDeps) {
  const registerDeps = {
    db: deps.db,
    navidrome: deps.navidrome,
    libraryRoot: deps.libraryRoot,
    provision: async (input: ProvisionInput) => {
      try {
        return await deps.provisioner.provision(input);
      } catch (err) {
        deps.reportError("ストレージ割当", err);
        throw err;
      }
    },
    publicUrl: deps.publicUrl,
    ...(deps.cloudStorage ? { cloudStorage: true } : {}),
  };

  return (contactId: string) => registerMember(registerDeps, { contactId });
}