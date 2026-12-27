// Questions of the tools that a person runs by hand. A key or an address typed here is in no shell history, argument list or log.
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

/** Asks one question. `hidden`: what is typed is not shown. */
export type Ask = (question: string, hidden?: boolean) => Promise<string>;

/** Asks at the terminal. A hidden answer is read without showing it. */
export const askAtTerminal: Ask = async (question, hidden = false) => {
  if (!process.stdin.isTTY) throw new Error("this tool asks questions, so it needs a terminal");
  process.stdout.write(question);
  const output = new Writable({ write: (chunk: Buffer, _encoding, done) => (hidden ? done() : void process.stdout.write(chunk, () => done())) });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  try {
    return await terminal.question("");
  } finally {
    terminal.close();
    if (hidden) process.stdout.write("\n");
  }
};
