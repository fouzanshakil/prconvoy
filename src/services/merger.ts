import { mergeBlocker } from '../core/queue';
import type { Account, MergeMethod, PullRequest } from '../core/types';
import { type Client, HostError, merge, readPullRequest } from '../hosts';

export interface MergeStep { pr: PullRequest; account: Account; /** The commit the person looked at. */ oid: string; method: MergeMethod }
export type MergeOutcome = { id: string; state: 'merged' | 'failed' | 'skipped'; message?: string };

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Merges one after another, in the order given. Each is read again right before its merge, because the one before it
 * may have changed things. The first that can't be merged stops the rest, since later ones may depend on it.
 */
export async function mergeInOrder(steps: MergeStep[], clientFor: (a: Account) => Promise<Client>, onStep: (o: MergeOutcome | { id: string; state: 'merging' }) => void, waitMs = 2000): Promise<MergeOutcome[]> {
  const out: MergeOutcome[] = [];
  let stopped = false;
  for (const step of steps) {
    let o: MergeOutcome;
    if (stopped) o = { id: step.pr.id, state: 'skipped', message: 'Not merged, because an earlier one stopped.' };
    else {
      onStep({ id: step.pr.id, state: 'merging' });
      try { await mergeOne(step, await clientFor(step.account), waitMs); o = { id: step.pr.id, state: 'merged' }; }
      catch (e) { stopped = true; o = { id: step.pr.id, state: 'failed', message: (e as Error).message }; }
    }
    out.push(o);
    onStep(o);
  }
  return out;
}

const CHANGED = 'Someone pushed after you looked at it. Open it again before merging.';

async function mergeOne(step: MergeStep, gh: Client, waitMs: number): Promise<void> {
  for (let tries = 0; ; tries++) {
    const now = await readPullRequest(gh, step.account, step.pr.repo, step.pr.number);
    if (now.state !== 'OPEN') throw new Error(now.state === 'MERGED' ? 'It was already merged.' : 'It was closed.');
    if (now.pr.headOid !== step.oid) throw new Error(CHANGED);
    if (now.pr.base !== step.pr.base) throw new Error(`Its base branch is now ${now.pr.base}, not ${step.pr.base}. Look at it again before merging.`);
    const blocker = mergeBlocker(now.pr, now.view);
    if (!blocker) break;
    const settling = !now.pr.isDraft && now.pr.mergeable === 'UNKNOWN' || now.pr.mergeState === 'UNKNOWN';
    if (!settling || tries >= 5) throw new Error(`Not merged: ${blocker}.`);
    await pause(waitMs);
  }
  try { await merge(gh, step.pr, step.oid, step.method); }
  catch (e) { throw e instanceof HostError && e.status === 409 ? new Error(CHANGED) : e; }
}
