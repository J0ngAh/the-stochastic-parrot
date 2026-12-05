// The one seam between the regulars and a language model. Replies call `speak` and never know which model answers;
// tests inject a fake (useSpeak) and the Worker wraps Workers AI. The model only supplies words: it gets no tools,
// and its output is screened like a patron's line before anyone sees it.

export type SpeakInput = {
  messages: { role: 'system' | 'user'; content: string }[];
  max_tokens: number;
  temperature?: number;
};
/** One completion. Rejects on any failure; `signal` aborts at the hard timeout. */
export type Speak = (input: SpeakInput, signal: AbortSignal) => Promise<string>;

/** Workers AI through the binding (no key). The OpenAI-shaped answer carries the text at choices[0].message.content. */
export const workersAi =
  (ai: Ai, model: string): Speak =>
  async (input, signal) => {
    // The model id is a var, not one of the binding's typed literals.
    const loose = ai as unknown as { run(model: string, input: SpeakInput, options: AiOptions): Promise<unknown> };
    const out = (await loose.run(model, input, { signal })) as { choices?: { message?: { content?: unknown } }[] } | null;
    const text = out?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new Error('no text in the model output');
    return text;
  };
