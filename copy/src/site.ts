// Plain build-time copy. No app, wallet, schema, environment or React imports.
export const siteCopy = {
  title: 'Sovran - Bitcoin and Cashu ecash wallet',
  description: 'A Bitcoin and Cashu ecash wallet. Pick your mint and start small.',
  hero: {
    title: 'Bitcoin &\necash wallet.',
    text: 'Built for everyday payments with Cashu.',
    alt: 'The Sovran wallet screen: a balance from the selected mint, Receive, scan and Send buttons, and recent payments.',
  },
  proof: {
    source: { label: 'Source on GitHub', href: 'https://github.com/SovranBitcoin/Sovran' },
    grant: { label: 'OpenSats grant', href: 'https://opensats.org/blog/twelfth-wave-of-bitcoin-grants#sovran' },
  },
  faq: [
    { question: 'What is Sovran?', answer: 'Sovran is a Bitcoin and Cashu ecash wallet for your phone. It supports Lightning payments, Nostr contacts, silent NIP-17 ecash receiving, nearby NFC/Bluetooth handoffs, and pluggable mint discovery. Features vary by platform and installed version.' },
    { question: 'Do I hold my own money?', answer: 'Your phone holds your keys and digital cash. The issuing mint holds the backing bitcoin and must redeem your ecash, including when the mint is Sovran-branded. Community reviews, operator reputations, and payment-test results from auditors can help you compare mints. They do not prove reserves or guarantee future reliability. A mint can fail or restrict redemption. Start with small amounts you can afford to lose.' },
    { question: 'How do I back it up?', answer: 'Keep your recovery words safe and save the URLs of your mints. Sovran makes a best-effort search for mints and uses available records to recover ecash. It may not find everything: words alone do not guarantee recovery of every token, message, or pending payment. If you imported a Nostr identity, back up its private key separately; your recovery words cannot recreate it. Sovran cannot reset lost words.' },
    { question: 'Is my public identity connected to my money?', answer: 'For profiles you create in Sovran, your recovery words derive separate Nostr identity keys and Cashu wallet keys. Your Nostr key alone does not recreate your Cashu wallet. Keep it private, though: someone who gets it may read retained messages and spend unredeemed ecash tokens inside them. Payment addresses, public posts, timing, and network information can still link activity across separate keys.' },
    { question: 'Can I pay people without the internet?', answer: 'Supported NFC and Bluetooth paths can hand off ecash tokens offline. The recipient needs the relevant mint to check spendability and redeem them. An offline handoff is not proof of settlement, and support varies by device and version.' },
    { question: 'Is Sovran open source?', answer: 'The main Sovran app source is published under the Mozilla Public License 2.0 (MPL-2.0). You can read the code and its license on GitHub. Dependencies, artwork, and other components have their own licenses. This does not mean every hosted service is open source or every store build is reproducible.', links: [{ label: 'View the source', href: 'https://github.com/SovranBitcoin/Sovran' }, { label: 'Read the MPL-2.0 license', href: 'https://github.com/SovranBitcoin/Sovran/blob/main/LICENSE' }] },
    { question: 'Which phones can run it?', answer: 'Sovran has iOS and Android download options. Each store has its own release schedule, so versions and features may differ. The download page checks current availability before showing a link.', links: [{ label: 'See download options', href: '/download' }] },
  ],
  risk: 'Experimental Cashu ecash. Mints hold the backing bitcoin and can fail. Start small.',
  downloads: {
    loading: 'Checking availability...',
    failure: 'Could not check availability. Try again.',
    ready: 'Availability checked.',
    unavailable: 'Not available',
    retry: 'Retry',
  },
} as const;
