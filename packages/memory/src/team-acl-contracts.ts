/** Public contracts for P1 team sharing / space ACL (Spec #37 T16 / ticket #53, CAP-15). */
import type { MemoryScope } from './contracts.ts';
import type { ContextMemoryRecord } from './record-contracts.ts';
import type { MediaRef } from './media-ref-contracts.ts';

export const MEMORY_SPACE_TYPES = ['personal', 'project', 'team'] as const;
export type MemorySpaceType = (typeof MEMORY_SPACE_TYPES)[number];

export const MEMORY_SPACE_MEMBER_PRINCIPAL_TYPES = ['user', 'agent', 'role'] as const;
export type MemorySpaceMemberPrincipalType = (typeof MEMORY_SPACE_MEMBER_PRINCIPAL_TYPES)[number];

export const MEMORY_SPACE_MEMBER_ROLES = ['owner', 'writer', 'reader'] as const;
export type MemorySpaceMemberRole = (typeof MEMORY_SPACE_MEMBER_ROLES)[number];

export const MEMORY_SPACE_POLICY_VERSION = 'memory-space-acl/v1' as const;
export const MEMORY_SPACE_NOTICE = 'Team spaces are explicit shared scopes. Membership is re-checked on every read and write; revocation takes effect immediately. A copy into another space is a new logical record with an originRef and never silently changes the source scope.' as const;

/** One shared memory container. `personal` spaces are owned by a single user; team/project spaces may have members. */
export interface MemorySpace {
  readonly id: string;
  readonly type: MemorySpaceType;
  readonly ownerId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One membership row. A revoked row keeps its history (revokedAt is set, never deleted). */
export interface SpaceMember {
  readonly spaceId: string;
  readonly principalType: MemorySpaceMemberPrincipalType;
  readonly principalId: string;
  readonly role: MemorySpaceMemberRole;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface MemorySpaceCreateInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly type?: MemorySpaceType | undefined;
  /** Only an explicit host/owner act may create a space on behalf of another owner; default caller.userId. */
  readonly ownerId?: string | undefined;
}

export interface MemorySpaceMemberGrantInput {
  readonly principalType: MemorySpaceMemberPrincipalType;
  readonly principalId: string;
  readonly role: MemorySpaceMemberRole;
}

export interface MemorySpaceMemberTarget {
  readonly principalType: MemorySpaceMemberPrincipalType;
  readonly principalId: string;
}

export interface MemorySpaceMemberResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly member?: SpaceMember | undefined;
}

export interface MemorySpaceAuditEntry {
  readonly id: string;
  readonly spaceId: string;
  readonly actor: string;
  readonly action: string;
  readonly targetPrincipalType?: string | undefined;
  readonly targetPrincipalId?: string | undefined;
  /** Content-free detail (role, logicalId, counts). Never a claim, excerpt or statement. */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface MemorySpaceSearchQuery {
  readonly query?: string | undefined;
  readonly spaceId?: string | undefined;
  readonly spaceIds?: readonly string[] | undefined;
  readonly limit?: number | undefined;
  readonly includeHistory?: boolean | undefined;
}

export interface MemorySpaceSearchResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly items: readonly ContextMemoryRecord[];
  readonly total: number;
  readonly truncated: boolean;
  /** The caller-authorized spaces actually searched (requested ∩ active membership). */
  readonly spaceIds: readonly string[];
  /** Media references attached to matched evidence (shared evidence interface, CAP-16). */
  readonly mediaRefs: readonly MediaRef[];
  readonly notice: string;
}

export interface MemorySpaceCopyInput {
  readonly sourceRef: string;
  readonly targetSpaceId: string;
}

export interface MemorySpaceCopyResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly record?: ContextMemoryRecord | undefined;
  readonly sourceLogicalId?: string | undefined;
  readonly sourceVersionId?: string | undefined;
  readonly originRef?: string | undefined;
}

export interface MemorySpaceListQuery {
  readonly scope?: MemoryScope | undefined;
}
