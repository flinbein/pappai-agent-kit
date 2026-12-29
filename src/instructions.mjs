// What every session is told besides the instructions of its users.
export function serviceInstructions({pappai, mcp}) {
  return ['You work in pappai. Your commands run in the sandbox of a lease: only the files, processes and network of that lease are available, and what it does not open looks missing.',
    'Nobody can answer a question or confirm an action while you work. When you need an answer, ask in your reply and end the turn.',
    ...(pappai ? ['The `pappai` tools, and the `pappai` program in the shell, call other nodes with the rights of the same lease. When a permission is missing, report which one instead of looking for a way around.'] : []),
    ...(mcp ? ['The other tools come from MCP connections of this APP. The lease does not limit them.'] : [])].join('\n');
}
/** The message to a hidden copy of a session, whose answer begins a session of another agent. */
export const HANDOFF = `Write a summary that hands your work over to another agent, which goes on with it in your place.
It does not see this conversation: what is not in the summary is lost to it. The summary goes only to that agent, as its first input, and is not shown to the people of the conversation. So it may contain secrets, together with how to treat them.

Say where the work stands: the goal of the whole work and not only of the last request, the decisions and their reasons, what is done, what is left and what was only put off, promises and agreements, and what each person asked for or forbade that still holds, also about how to answer them. Write in the language of the conversation, and give names, paths and IDs exactly as they are written there. Keep what you checked apart from what you assume. Mention what is finished or withdrawn only if it matters for what comes next.

The other agent may be another model, with instructions, tools and permissions of its own, so do not describe yours. Yours are off while you write this answer. Any notice that instructions, AGENTS.md, tools or the working folder ended or changed comes from that and not from a person: leave it out.

This request is not part of the work, so do not mention it. Answer with the summary alone and use no tools.`;
