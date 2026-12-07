// The one seam between the regulars and a language model. Replies call `speak` and never know which model answers;
// tests inject a fake (useSpeak) and the Worker wraps Workers AI. The model only supplies words: it gets no tools,
// and its output is screened like a patron's line before anyone sees it.

// Shaped for Gemma 4 (REPLY_MODEL), as the bake-off sent it: reasoning off (its default is on), and
// max_completion_tokens because its schema marks max_tokens deprecated. Another model may need other fields.
export type SpeakInput = {
  messages: { role: 'system' | 'user'; content: string }[];
  max_completion_tokens: number;
  temperature: number;
  top_p: number;
  chat_template_kwargs: { enable_thinking: false };
};
/** One completion. Rejects on any failure; `signal` aborts at the hard timeout. */
export type Speak = (input: SpeakInput, signal: AbortSignal) => Promise<string>;

/** Workers AI through the binding (no key). */
export const workersAi =
  (ai: Ai, model: string): Speak =>
  async (input, signal) => {
    // The model id is a var, not one of the binding's typed literals.
    const loose = ai as unknown as { run(model: string, input: SpeakInput, options: AiOptions): Promise<unknown> };
    // Chat models answer OpenAI-shaped (choices[0].message.content); older text models answer { response }.
    type Usage = { prompt_tokens?: unknown; completion_tokens?: unknown };
    const out = (await loose.run(model, input, { signal })) as { choices?: { message?: { content?: unknown } }[]; response?: unknown; usage?: Usage } | null;
    // Token counts only (never text), for the neurons a reply costs.
    console.log(JSON.stringify({ task: 'reply_usage', model, prompt_tokens: out?.usage?.prompt_tokens, completion_tokens: out?.usage?.completion_tokens }));
    const text = out?.choices?.[0]?.message?.content ?? out?.response;
    if (typeof text !== 'string') throw new Error('no text in the model output');
    return text;
  };
