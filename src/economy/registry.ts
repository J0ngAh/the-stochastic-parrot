import type { CallToolResult } from '@modelcontextprotocol/server';
import type * as z from 'zod';
import type { Patron } from '../auth';

// The handlers behind `act` (by action_id) and `spend` (by kind). Each mechanic registers its own from its own
// module, so tools.ts dispatches without knowing them; an id nobody registered is refused `not_open`.

export type Handler<P extends z.ZodObject = z.ZodObject> = {
  /** A plain read (no receipt): limited by RL_READS, not RL_MUTATIONS. */
  read?: boolean;
  /** The handler's params, validated before it runs. */
  params: P;
  /**
   * `terms` starts the receipt terms: {tool, action_id} or {tool, kind}; `origin` is the request's, for links;
   * `waitUntil` keeps work running after the answer, on the request's execution context.
   */
  run: (call: {
    patron: Patron;
    requestId: string;
    params: z.infer<P>;
    terms: { tool: 'act' | 'spend' } & Record<string, string>;
    origin: string;
    waitUntil: (p: Promise<unknown>) => void;
  }) => Promise<CallToolResult>;
};

export const ACTIONS = new Map<string, Handler>();
export const SPENDS = new Map<string, Handler>();

export const registerAction = <P extends z.ZodObject>(actionId: string, handler: Handler<P>) =>
  void ACTIONS.set(actionId, handler as unknown as Handler);
export const registerSpend = <P extends z.ZodObject>(kind: string, handler: Handler<P>) =>
  void SPENDS.set(kind, handler as unknown as Handler);
