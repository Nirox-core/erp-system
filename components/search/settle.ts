/** The answer of a server action, or null when none came (the connection dropped): say `errors.noReply` and unlock the form. */
export async function settle<T>(run: Promise<T>): Promise<T | null> {
  try {
    return await run;
  } catch (err) {
    console.warn("[search] no answer from the server", err);
    return null;
  }
}
