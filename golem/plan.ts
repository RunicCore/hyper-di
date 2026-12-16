// The plan entry of the di block (`golem.plan`) for the @hyperts/di Golem plugin.
// Core loads it when it reads golem.yaml, so it imports no TypeScript and no rewrite code.
import { isRecord } from '@exprtlabs/golem/internal/plan-support';
import type { GolemPlanEntry } from '@exprtlabs/golem/generator-api';

const BLOCK = 'di';

function assertAllowedKeys(value: unknown, allowed: readonly string[], label: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unknown ${label} key: ${key}.`);
  }
}

function checkExtensions(value: unknown): void {
  if (value === undefined) return;
  const label = `${BLOCK}.extensions`;
  assertAllowedKeys(value, ['hyperts'], label);
  const hyperts = value.hyperts;
  if (hyperts === undefined || hyperts === null) return;
  assertAllowedKeys(hyperts, [], `${label}.hyperts`);
}

export const plan: GolemPlanEntry = {
  declare(context) {
    assertAllowedKeys(context.block, ['extensions'], BLOCK);
    checkExtensions(context.block.extensions);
    return [];
  },
};
