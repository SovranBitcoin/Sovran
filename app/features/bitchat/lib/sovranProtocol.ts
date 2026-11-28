/**
 * Sovran's own messages over BitChat (`sovran:<kind>:<version>:…`, such as the
 * nearby payment and capability) are for the listeners that handle them, never
 * for the chat, whatever their kind or version: a later version must not show
 * its proofs as a bubble, and a person cannot send one as a chat message.
 */
export const isSovranProtocolMessage = (content: string) => content.startsWith('sovran:');
