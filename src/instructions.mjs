// What every session is told besides the instructions of its users.
export function serviceInstructions({pappai, mcp}) {
  return ['You work in pappai. Your commands run in the sandbox of a lease: only the files, processes and network of that lease are available, and what it does not open looks missing.',
    'Nobody can answer a question or confirm an action while you work. When you need an answer, ask in your reply and end the turn.',
    ...(pappai ? ['The `pappai` tools, and the `pappai` program in the shell, call other nodes with the rights of the same lease. When a permission is missing, report which one instead of looking for a way around.'] : []),
    ...(mcp ? ['The other tools come from MCP connections of this APP. The lease does not limit them.'] : [])].join('\n');
}
/** The message to a hidden copy of a session, whose answer begins a session of another agent. */
export const HANDOFF = 'Write a summary from which another agent can go on with this work without the history. Name the goal, what was decided and why, what is done, the files that matter, and what is left. Write nothing about your own instructions, AGENTS.md or CLAUDE.md, skills, tools, permissions, model and environment, and not that any of them ended, changed or are missing: the other agent gets its own, and yours are off only while you write this. What a person asked for or forbade is part of the work and belongs in the summary. Only the other agent reads the summary: write out in full what you were asked to remember, also what must not be told to others yet, and say that it must not. Answer with the summary alone and use no tools.';
