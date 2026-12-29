# How MiaSDR works

## The loop

A job runner (the tick) runs every 60 seconds. Each tick does these steps in order:

1. **Read inboxes.** For every connected mailbox, the app asks Gmail for new messages since a stored cursor. It does not receive pushes from Google, so a reply can take up to a minute to appear. LinkedIn replies arrive by webhook when the provider sends them. For a provider that does not, the app reads the chats about every 10 minutes.
2. **Apply what it found.** Bounces, replies and auto-replies update leads and campaigns.
3. **Send.** The app claims at most one due email per mailbox, checks the rules below one more time, and sends it through Gmail.

Reading comes before sending in each tick, so a reply that arrived since the last tick stops the next email before it is claimed.

## What stops outreach

Any of these ends a lead's sequence and cancels its unsent steps and unsent drafts.

| Event | Effect |
| --- | --- |
| A real reply on any channel (email or LinkedIn) | The lead's sequence stops in every campaign. The reply lands in the Inbox. |
| Do-not-contact on the person | Blocks every channel. A person sets it, with a reason, on the lead page, the contact page, the deal page or the Inbox thread, or for many contacts at once from the Contacts bulk bar. |
| Suppression list | An address that unsubscribed, hard-bounced or was added by hand. It blocks email to that address in your organization. An address that unsubscribed or was added by hand also blocks LinkedIn outreach to its owners: their live sequences and follow-ups end on every channel, no new campaign takes them, and a removed lead cannot be restored. |
| Hard bounce | The address goes on the suppression list and its email sequences and email follow-ups end. A bounce says the address is bad, so LinkedIn outreach to the same person goes on. |
| 5% or more bounces with at least 20 sends since the campaign last started | MiaSDR pauses the campaign and states the numbers on its page and in Actions. A person resumes it, which starts a new count. |
| Unsubscribe link or one-click header | The address goes on the suppression list, and the sequences and follow-ups of the people with that address end on every channel, LinkedIn included. |
| The lead becomes a contact: you create a deal for it, press Make contact on the lead page, or confirm the matching-lead step of Add contact | Its pending and active enrollments end in every campaign with the stop reason "Became a contact", its follow-ups after a reply end, and the app discards their unsent drafts. A contact cannot go back to Leads or join a campaign again, even after you delete its deal. The Create deal and Make contact dialogs name these counts before you confirm. |
| A person pauses or completes the campaign | Nothing more sends from it. A paused campaign releases a send that was reserved but not yet made. |

These do not stop outreach:

- An auto-reply (out-of-office) is counted and the sequence continues.
- A soft bounce is counted only.
- A bounce notice that cannot be tied to a mail you sent, or that fails the sender checks, does not suppress the address. It shows as an unverified bounce for a person to review.
- The app flags a reply that asks to stop in two ways: its words ask, in English, Korean, Japanese, Spanish, German or French, with or without an AI key, or the AI picks Asked to stop, which waits for a check. The thread's type line and the Actions row show "Possible stop request" with Review stop request, which opens Stop contacting. Contact stops only when a person chooses Stop contacting there. Follow-ups for that reply stop and get no draft, whichever type the AI or a person picks, even when a person picks before the AI reads the reply. The app does not suppress on its own, because quoted text can fake a stop request, and changing a reply type never marks anyone do not contact.

Before each send the app checks the campaign status, the suppression list (on LinkedIn, for the reasons that block it), do not contact and the enrollment status again, right before the provider call. A reply that lands in the seconds between that check and Gmail's answer cannot be undone, so one more email can go out in that window. The same holds for a conversion: a send the app claimed before the deal and the conversion commit may still go out.

## Contacts that start in the CRM

Add contact on Contacts (or on a company page with no contacts) creates a person who is a contact from the start, with an optional deal in the same form. The person never enters a campaign. When a lead with the same email or LinkedIn profile exists, the dialog offers to make that lead a contact instead and keeps the lead's saved details. Add company lists a company in Companies before it has a contact.

## Contact delete and Email suppressed

You can delete a contact from its page once it has no open deal, no send in flight, no campaign send in the last 24 hours and no LinkedIn invitation in the last 7 days. The dialog lists what goes with the contact: closed deals, conversations and messages, notes, tasks, history, enrollments and sends. Campaign reports drop those sends.

The delete keeps the address blocked when the contact was marked do not contact or the address already sat on the suppression list: the dialog reads "{email} stays Email suppressed." An unmarked contact's address leaves no block behind, and a LinkedIn-only do not contact ends with the delete. A new message, a re-import or a table handoff brings the person back as a new lead with no history.

## Reply types

The AI picks a reply type for each reply, such as Meeting requested, Not now or Out of office. Each type sits in one of four groups: Interested, Existing customer, Not interested and Other. The types are fixed, and Settings > Reply handling lists them with what each one does:

- **Reply draft.** The AI writes one, or none.
- **Follow-ups.** They keep going or stop, for campaigns that draft follow-ups after a reply.

An AI pick sends nothing, because you approve every draft before it goes out. So a pick applies at once, with three exceptions that wait for a person: Asked to stop, a pick under the 85 percent Confidence floor, and a pick that would move a locked person out of Existing customer. A person who moves someone into Existing customer locks them there. Each pick keeps a copy of the rules it used. If a pick is wrong, correct it with Change type or Undo.

You change a conversation's type with Change type on the thread. The dialog says what the change does to the reply draft, follow-ups and contact before you confirm. Picking Asked to stop there asks whether to stop contacting the person too; Only change the type stops nothing.

## Follow-ups after a reply

Each email campaign has a setting, Follow-ups after a reply, on its Settings tab.

- **Off, hand to the Inbox** (default). The campaign writes nothing more for the lead. You answer from the Inbox. The AI still drafts a first reply for reply types set to Write one.
- **AI drafts, you approve.** The campaign has one flow. Step 1, "Reply to their answer", is the draft the AI pick already queued. Each "Follow-up" step waits a number of days, then the AI writes a draft from the step's Goal. A person approves each message, unless an owner or admin let MCP agents send. A follow-up flow only creates drafts.

The campaign that most recently emailed the lead owns the conversation. Its flow starts when a reply type whose Follow-ups rule is Keep going applies to the reply, whether the AI applied it, a person accepted it or a person picked it. A type set to Don't write a reply draft skips step 1, and the later steps still run. A reply, do-not-contact, unsubscribe, bounce, closing reply handling and the lead becoming a contact stop the follow-ups, and so does a move to a reply type set to Stop. The campaign lists those types under "Stops for these reply types". The starter types that stop are Customer question, the Not interested types (Asked to stop, Not now, Already has a tool), Wrong person, Referred someone else, Left company and Out of office. The Inbox thread has Pause follow-ups, Resume, Skip step, Stop follow-ups and Restart follow-ups for one conversation, in its Follow-ups section. A contact gets no follow-ups: for a contact the section shows the controls disabled with "The person is a contact, so follow-ups do not apply." Follow-ups in progress are listed on the campaign's Settings tab, each with a link to its Inbox thread.

Save stores and publishes the flow. New follow-ups use the newest version, and follow-ups already in progress keep the version they started on. Switching back to "Off, hand to the Inbox" stops follow-ups in progress after you confirm. LinkedIn campaigns stay on the default because follow-up drafts support email only.

A global send pause exists for incidents, see [docs/operations.md](../operations.md).

## What leaves your server

MiaSDR runs on your server and database. It talks to these services, and only when you configure them.

| Service | What it receives | When |
| --- | --- | --- |
| Gmail (Google) | Each outgoing email with its recipient, subject and body. Requests to read new mail in the connected mailboxes. | Mailbox connected |
| Your LinkedIn provider (Unipile, Edges, gtm-api or Linked API) | Your key for that provider, LinkedIn profile lookups, invitations with their note, messages and search URLs, for the LinkedIn accounts you connect. | LinkedIn connected |
| AI provider (Anthropic, Vercel AI Gateway or OpenRouter) | The inbound message text and thread subject, the lead's name, title and company (and email for some prompts), your Brain items (the kinds reply prompts read), operator instructions and business context, notes left on a reply type change, and the sender name. The grid's AI columns send the cell values their prompt uses. Calls use your organization's own key. A gateway forwards each request to the provider of the model you picked. | An AI provider is connected |
| Resend | Auth emails: invitations, password resets and verification. | `RESEND_API_KEY` and `AUTH_EMAIL_FROM` set. Without them the text goes to the server log. |
| Enrichment providers | The cell values a Tables enrichment sends to the provider you configured. A Custom HTTP provider can call only the hosts in `GRID_HTTP_ALLOWED_HOSTS`. | You run an enrichment |

Saved credentials stay encrypted in your database with `INTEGRATION_CREDENTIALS_KEY`. The AI adapter does not log message bodies or keys.

Every recipient also gets the unsubscribe link, which points at your own `APP_URL`.

## Who approves what

The AI picks reply types and writes drafts. A person approves and sends each reply in the Inbox. An owner or admin can also let AI agents connected over MCP send replies, under Settings, Organization, "Agents can send"; it is off until they turn it on, and agents then reply only to people a campaign or a person already reached, within daily limits ([MCP](mcp.md)). Follow-ups after a reply write drafts, and a person or such an agent sends each one. Campaign emails you write yourself send on their own once you start the campaign.

## Limits you can rely on

- Daily limit per mailbox (1 to 200, default 30), counted in the mailbox's time zone.
- Working hours per mailbox.
- A random gap between sends (18 to 24 minutes by default).
- LinkedIn: 5 invitations a day on a free account and 30 on premium, 100 a week at most, with 10 to 20 minutes between invitations.

Details and tuning are in [Operations](../operations.md).
