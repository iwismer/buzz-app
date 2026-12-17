# Mentions

Find and mention people, agents, and teams while you write.

## Getting started

1. Type @ in the composer and pick someone from the suggestions.
2. Or choose **Mention a member** to search everyone in your community.
3. Pick a team to mention all of its members at once.
4. Pick a group by its handle, such as `@design`, to mention everyone in a
   group anyone may mention.

---

# Mention rules

`version 7` · `client contract` · `adds the g tag`

## Abstract

This contract says who a user can mention in a channel message, how a client
orders the choices, when Space or closing punctuation completes a mention, and
what a client sends when the user mentions someone outside the channel. Clients
that follow it give the same search the same list and send the same tags.

The built-in Mentions feature implements the chooser: the choice set, matching,
order, and selection by Space or closing punctuation. The composer decides which
keys a draft may address and shows, in the draft, who is outside the destination.
The relay message writer and message fold implement the tags. This directory
owns the spec and the [portable fixtures](mention-rules.fixtures.json).

This is an extraction of the behavior in
[buzz-app #257](https://github.com/block/buzz-app/pull/257) and
[buzz-app #258](https://github.com/block/buzz-app/pull/258), with the archive
rule from [#256](https://github.com/block/buzz-app/pull/256) and the prose rule
from [#303](https://github.com/block/buzz-app/pull/303). It adds no event
kind. It uses `p` tags and the two-field `mention` tag that other Buzz clients
already write. Labels come from the
[contextual identity names](../identity-naming/README.md) contract.

MUST, MUST NOT, SHOULD, and MAY have their RFC 2119 meanings.

## Terms

- **Key**: a Nostr public key, as 64 lowercase hex characters.
- **Exact public key**: a query that, ignoring surrounding whitespace, is 64
  hex characters in either case, or a complete all-lowercase or all-uppercase
  npub, with or without a `nostr:` prefix in any case, that decodes to a
  32-byte key. A partly typed npub, or one with mixed case, a bad checksum or a
  payload of another length, is a name search.
- **Choice**: one key the user can mention. It has a **name** (the identity's own
  name), a **label** (the name shown in the chooser, possibly qualified, for
  example `Wes’s Honey` or `Honey · 4prr`), and **aliases** (the real names known
  for that key). A choice with no known name has no aliases. Its label is only a
  key fallback.
- **Member**: a key in the channel's current member list.
- **Outside**: a choice that is not a member.
- **Recipient**: a key that the message addresses and notifies.
- **Reference**: a key that the message names without notifying.

## Scope and authority

Choosing a person does not give them access. A mention does not promise that an
agent will accept or answer. The existing channel membership, add-member
permission, and Solo chat invitation rules stay the authority. Labels are
presentation only. Clients MUST send and store exact keys, not labels.

This contract does not define profile validation, archive state, presence, or
agent ownership proof. Ownership here is a ranking hint, not authorization: an
agent is the viewer's when it is one of the viewer's own agents, or when the
client has verified the owner claim in its signed profile and that owner is the
viewer. An owner claim the client has not verified can still qualify the
agent's label (`Wes’s Sol`), but it never makes the agent the viewer's.

## 1. Choice set

For any known channel (stream, untyped channel, forum or DM) that is not
archived and not read-only, the choice set is:

1. the channel's members;
2. the agents that the client offers for mention in this channel. The desktop
   offers the viewer's own agents of this community in a stream or forum where
   the viewer can add members, and in a DM;
3. the viewer's own agents from their other communities, which the client can
   bring into this one (section 7), in a stream or forum where the viewer can
   add members and in a DM that adds agents; and
4. people and agents found by a community directory search for the current query.

Solo chats MUST NOT add agents from other communities. A Solo chat composer
that invites agents (the chat and its threads, the owner's or a shared chat's)
offers the Solo chat's own agent list instead of item 3, and also offers item 4
so people can name anyone. It never adds directory people: an outside key that
is not one of the viewer's own agents is a reference (section 7). When the
owner's composer limits members to its own roster, the directory MUST NOT
bring back a member that the roster leaves out, nor one of the viewer's own
agents that it leaves out, such as an agent a region's plugin refuses. A New chat's composer follows the
same rule before its chat is listed: its reserved id stands for a Solo chat
holding only the viewer. The Solo toolbar's agent menu picks agents only and
MUST NOT search the directory. Other Solo chat composers, such as media
comments and edits, do not invite agents and offer the members only.
A New message's composer follows the DM rule before its DM is listed: its
reserved id stands for a DM whose members are the chosen recipients, so it
offers them and item 4, and anyone else named is a reference.
Archived or read-only channels have
no choices. Clients MUST exclude invalid keys and identities known to be
archived, except the viewer's own key: a user always sees themself. Unknown
archive state does not exclude a key.

Labels MUST be resolved against the whole choice set, not only the rows that
match the search. Directory people with no cached profile still take part, so
namesakes get qualified labels.

## 2. Query syntax

Inline completion opens on `@` at the start of the text or after whitespace,
`(`, `[`, or `{`. The query is the text from after `@` up to the caret. It MUST
NOT contain `@`, a line break, or a tab. It MAY contain spaces. A client MAY look
back only 160 characters from the caret. A caret outside the text gives no query.

A query with a space is **admitted** only while it is still the start of a
known name. Compare with the section 3 normalization of the names, but do not
trim the query: its trailing space matters here. A query that is a complete
known name plus a trailing space is not admitted, so the user can keep typing
prose. The known names are the aliases and labels of the current choice set,
including people that the directory search for this query found. This check is
the `admission` fixture section.

Admission does not decide whether the client searches. A multi-word query can
name someone the client does not know yet, for example `@Mary J` for a Mary
Jane outside the channel. The client MUST still run the directory search for
it (subject to section 6), and it checks admission again with the names that
search finds. The client MUST close the inline chooser for a query that is not
admitted only when no directory search for it is pending and the last search
did not fail. While the search runs, the chooser shows no rows for that query.
If the search fails, the chooser keeps its error and a way to retry. The
desktop UI test "a failed multi-word directory search keeps its error and
retry" in [solo-agents.test.tsx](solo-agents.test.tsx) covers this case:
`@Mary J` fails, then Retry finds Mary Jane. The client MAY skip the search
only for the refuted prefix in section 6, or when a complete finished search
for a prefix of the query already answers it (section 6). An `@` inside a mention
that the user already selected, or that is pending (section 5), including one
that has extended over the words typed after it, does not open a query.

## 3. Matching (normative)

Normalize the query and each name the same way. For each code point, apply
Unicode NFKD, remove the combining accents in the Unicode "Combining
Diacritical Marks" blocks (U+0300–U+036F, U+1AB0–U+1AFF, U+1DC0–U+1DFF,
U+20D0–U+20FF, U+FE20–U+FE2F), lowercase (ECMAScript `toLowerCase`), and
replace final sigma `ς` with `σ`. Then trim both ends (ECMAScript `trim`). So
`jose` matches `José`, and `παρος` matches `ΠΑΡΟΣ`. Other marks stay: in many
scripts they make a different letter, so `राम` does not match `रम` and `ジョン`
does not match `ション`. Letters without a decomposition do not fold: `ø`, `ł`,
`æ`, `ß` and `ı` stay themselves. Use Unicode 15.0 or later data; Unicode
normalization does not change for assigned characters, so later versions give
the same fixture results. The `matching` fixtures pin cases that differ between
common folding APIs. A client MUST
NOT substitute a broader case or diacritic folding (for example, Swift
`.diacriticInsensitive` or full Unicode case folding).

Space selection (section 5), query admission (section 2, without trimming the
query), and ordering by normalized labels (section 4) use this same
normalization. Shared code:
[person-match.ts](../../features/search/person-match.ts).

An empty query matches every choice at tier 0. Otherwise, a name matches the
query at the first tier that applies:

| Tier | Rule |
| --- | --- |
| 0 | The name equals the query |
| 1 | The name starts with the query |
| 2 | A word of the name equals the query |
| 3 | A word of the name starts with the query |

A **word** is a run of letters, marks, and digits (Unicode general categories
L, M, and N). Every other code point separates words, so `jane` finds
`Mary-Jane` at tier 2 and `brien` finds `O'Brien`. For tiers 2 and 3, the match
starts where a word starts; it equals the word (tier 2) when the next code point
is not a letter, mark, or digit. A query that contains whitespace matches only
at tiers 0 and 1. Nothing else matches. Text inside a word does not match:
`oney` does not find `Honey`. This check is the `matching` fixture section.

**People search** (not mentions) MAY also match a query of several words in
any order, as tier 4 after tier 3: split the query into words as the name is
(runs of letters, marks and digits, so `smith-jones` is two); every word
but the last equals a different word of the name, and the last starts another
one. So `okafor ines` and `okafor in` find `Ines Okafor`, but `in ok` does not
(only the last word may be a prefix), and `ines ines`
does not (each query word needs its own name word). This is the relay's
NIP-50 word rule, so people the relay returns and people a client already
knows match alike. It uses the same normalization and words as above, and
applies only to a query that has whitespace; for those, tiers 0 and 1 still
win. Mention choosers MUST NOT use tier 4: a mention keeps a multi-word query
open only while it starts a known name (section 2), and `@mary j` still
lists `Mary Jane` and not `Jay Mary Jane`. The `peopleSearch` fixtures pin
tier 4; the `matching` fixtures stay the mention rule.

A choice's **match** is the tier of its label. If the label does not match, the
match is 4 plus the best tier among its aliases. A choice with no aliases never
matches a non-empty name query. An exact public key (Terms) is not a name
query: it matches only the choice with that key, at tier 0, even one with no
aliases. Partial keys, partial npubs and key fallback labels MUST NOT match.

## 4. Order (normative)

The viewer's **own agents here** are the agents of this community that are the
viewer's own (Scope and authority), not only by a verified owner claim, and not
from their other communities (section 1, item 3).

Remove choices that do not match. Sort the rest by the first rule that differs:

1. Everyone in this community before the viewer's agents from their other
   communities.
2. Members and the viewer's own agents here before other outside choices.
3. **Leading** choices before the others. Only a choice whose label matches
   the query (section 3, any tier) can lead, and only its aliases decide it,
   never generated label parts such as an owner prefix or key qualifier. A
   person leads when an alias equals the query. An agent that the viewer owns
   leads when an alias equals the query or is longer and continues it with a
   new word: the next code point after the query is not a letter, mark or
   digit, so `Sol 6` and `Sol-6` continue `sol` but `Solana` does not. Compare
   with the section 3 normalization. Other agents never lead, and an empty
   query leads no one. So `sol` puts the viewer's `Sol 6` above another
   person's agent named `Sol`, in the channel or not, but not above a person
   named `Sol`.
4. Lower match.
5. Lower best alias tier (the **base match**). This lets `Fizz` rank above
   `Fast Fizz` when both labels match at the same tier.
6. The viewer's own agents here first, then other agents that the viewer owns
   (often an old copy, the viewer's only by a verified owner claim), then all
   other choices, people included.
7. Members before outside choices.
8. Block label, by UTF-16 code unit order of normalized labels. Agents with the
   same values for rules 1 to 7 and the same normalized name form one **block**.
   A block's label is the lowest normalized label among its agents. A person, or
   an agent with a name of its own, is a block by itself.
9. On an equal block label: a person before an agent block. Two agent blocks
   are ordered by normalized name, and two people by key.
10. Inside a block:
    1. more recent explicit choice in this channel first;
    2. managed agents first;
    3. presence: online, then away, then unknown.
11. Normalized label, by UTF-16 code unit order.
12. Key.

Every rule is a key of one choice, so the order is the same for any input order.
A person or another name never sorts between two agents of one block. So a bare
`@` lists the viewer's own agents here (members first), then the other members,
then outside choices, then the viewer's agents from other communities.
Ownership overrides membership only for the viewer's own agents here, and never
for a copy owned only by a verified owner claim. Ownership overrides match only
through rule 3, and recency never overrides either. Recency is the client's
memory of explicit selections in this channel. The desktop keeps it in memory
for 100 channels and 100 keys each.

**Saved teams** (desktop behavior; not in the fixtures). A saved team row ranks
as one of the viewer's own agents here named by the team name, for rules 1 to 5
only: it leads when its name equals or continues the query. A team comes before
every choice it does not rank below on those rules, so a bare `@` lists teams
first, then the viewer's own agents, and an equal match puts a team ahead of
the viewer's agents. A better match still wins: `art` lists a person or agent
named `ART` before the team `art-crew`, while `review` lists the team
`review-crew` before another person's agent `Review Bot`. Teams that tie keep
name order. While its search is empty, the Solo toolbar's agent menu keeps
the agents addressed when it opened above everything, teams included.

## 5. Space or closing punctuation selects only an exact, unique name

When the user types Space after a query, a choice is the **exact name** among a
set of choices when all of these are true:

- the normalized query is not empty;
- it is the only choice in the set with aliases that has an alias or label equal
  to the query; and
- no choice in the whole known choice set has an alias or label that
  **continues** the query: the normalized name is longer, starts with the
  normalized query, and the next code point is not a letter, mark, or digit
  (`Jose Luis` and `Jose-Luis` continue `jose`; `Josefa` does not). A label's
  key qualifier or generated `(agent)` suffix only tells namesakes apart, so
  `Honey · 4prr` and a generated `Honey (agent)` do not continue `honey`.
  A literal name `Honey (agent)` still continues `honey`. A choice's own longer
  name does not continue the query when that same choice also has an alias or
  label equal to it: an agent known as both `Example` and `Example Agent` is one
  identity, not a namesake of itself, so `example` selects it. When a member
  with aliases has an alias or label equal to the query, only members' names
  count here: an outside choice's longer name never keeps a member's name from
  selecting (`Honey Bee` outside the channel does not block a member `Honey`).

An exact public key (Terms) is the exact name of the choice with that key, even
one with no aliases, and of no other choice, and no name continues it: a key
has no namesakes. Nor does a saved team with the same or a longer name keep it
from selecting. The steps below then apply as for a name.

The **local** choices are the ones known without the directory search: the
channel's members and the agents the client offers for mention (section 1, items
1 to 3, or a Solo chat's own agent list). The client selects:

1. the exact name among the local choices, once every member's name is known
   or known to be absent; otherwise
2. the exact name among the full choice set, once the full choice set is known:
   no directory search for this query is waiting, running, or failed, and the
   search reported no more pages.

In both cases the choice must be shown and can still be chosen. Check against
the whole set, not only the shown rows.

Local choices show before directory results (section 6), so a unique local name
selects at once: directory results cannot make it ambiguous, whether or not the
search has found them yet. A longer directory name never blocks a member's
name; it blocks another local name once the search reports it, but not before.
A member whose name is not known yet may be a namesake, so until it is, only
step 2 applies. A member whose profile read completed without finding a profile
has no name, so it cannot be a namesake and does not hold step 1 back; a failed
read is not evidence. A name that only a directory result has could still gain
a namesake from a pending search, so Space MUST NOT select it before the search
finishes. Otherwise Space is a normal
space. Tab, Enter, and a click select the highlighted row.

Closing punctuation typed straight after the query (`,` `.` `!` `?` `;` `:` `)`
or a closing quote `'` `’` `"` `”`) SHOULD select exactly as Space does, and the
client keeps the character after the mention in place of the space, so
`@Honey's` mentions Honey. Where Space would not select, the character is typed
into the query instead. A longer known name that blocks Space blocks every one
of these characters too, whichever character comes next in that name: `'`
after `Pat O` while a member `Pat O'Brien` is known stays in the query, and so
does `,` after `Wes` while a member `Wes Smith` is known. A saved team with
the same or a longer name blocks them too. Since an outside choice's longer
name never blocks a member's exact name, it cannot be typed out past one of
these characters or Space: with a member `Wes`, `@Wes Smith` mentions Wes,
followed by the text ` Smith`, even while `Wes Smith` outside the channel is
listed, and a member `Pat O` takes `@Pat O'Brien` the same way. This holds
for the agents the client offers outside the channel (section 1, items 2 and
3, or a Solo chat's own agent list) as for directory results: with a member
agent `Claude` and the viewer's offered `Claude Code`, `@Claude Code` mentions
Claude. The user picks such a choice from the list instead. One that
continues the member's name with another character, such as `Wes-Smith`, can
still be typed in full. Where
Space may hold a pending mention, so may this character, kept after the chip.
A selected or pending mention ends at a name boundary: the next character that
is not a letter, mark, digit or underscore.

While the client cannot yet decide — the member list, member names or agent
list is still loading, or a directory search for the query is waiting or
running — it MAY instead mark the query as a **pending mention**: a chip with
no recipient, shown as still resolving. When the full choice set is known it
applies this section to the pending name as if Space had been typed then: a
selection becomes the recipient (checked for admission as any selection is);
anything else, including a failed or truncated search or a bounded wait
expiring (desktop: 8 s), returns the text to prose. A name the client has
already declined is not pending: a trailing space or punctuation, a multi-word
query that continues no name, a saved team with the same or a longer name, or
a known choice whose name continues the query and blocks it whatever else
arrives (a loaded member `Mira Example` for `mira`) keeps Space a normal
space. The next word may complete the longer name (`@mira Example ` selects
the member), which a chip that ended the query could not. An outside choice's
longer name declines Space only once every member's name is known or known to
be absent: until then a member may still have the exact name, which an outside
name does not block. A pending name that, once the full choice set is known,
only longer known names keep from selecting (`Mira Example`, found by the
directory search for `mira` after the chip was held, while no member is named
`mira`) MAY instead extend over the words typed after the chip when they spell
one of those names up to a name boundary (`@mira Example hi` becomes a pending
`@mira Example` with ` hi` outside it), taking the longest name the words
complete, as Space would have needed all of it typed; this section then applies
to the longer name as if Space had been typed after it, under the same bound.
Words that stop mid-name or complete none of those names return the text to
prose. A pending mention, extended or not, MUST end at a name boundary: a name
character typed right after it (`@honey`, Space, Backspace, `suckle`) returns
it to the typed query, as an edit does to a recipient. The chooser then reopens over the typed name, and the complete search
for the pending name already settles the directory for every query extending
it (section 6), so no search is waiting and the Space that completes the
longer name selects it: `@mira Exam` returned to prose, then `ple ` selects
`Mira Example`. In a
DM when the person is not an agent the DM adds (section 7), or in a Solo chat
when the person is not one of the viewer's agents, a pending name that
resolves to someone outside the destination returns to prose, since the chooser's "Will not be notified" row was never shown. Sending while
a mention is pending waits for it, through such an extension; if a mention the
send waited for returns to prose, the client MUST NOT send in that same action,
since the user saw the name held and would notify no one: it keeps the draft,
says which name was not tagged and why (it could not be confirmed as one
person or agent, because nothing matched, several did or the search did not
finish; or the match could not be tagged here, would exceed the recipient limit
or would make the message too long), and the next send sends the text. A pending
mention is never a recipient or a reference (section 8).

### Pasted handles (desktop behavior)

An ordinary paste promotes standalone, single-word `@handles` in prose when
one current channel member has that exact name or verified username (section 3
normalization). This is not a directory search or an external-service identity
mapping. The host shares one member-profile read across the paste and waits for
current verified-alias reads, including confirmed absences, where enabled.
Incomplete evidence, ambiguous names and unknown names cannot select anyone.
Hosts without identity-read completeness keep handles literal. Existing roster
and archive restrictions still apply. Code, links, quotes and text outside the
paste are excluded, and Paste as plain text opts out. When external clipboard
HTML contains handles inside code, quotes or links whose positions cannot be
preserved, all handles in that paste stay literal.

While names load, the host uses the same pending chips and send/refusal rules
as section 5. Only resolved recipients consume the recipient limit, in paste
order. A literal fallback preserves the original inline formatting. The paste
and its chips undo together; redo of pending chips rereads membership and aliases.
Edits add no recipients.
The browser journey in `tests/browser/composer-paste.spec.mjs` verifies the
resulting signed notification tags.

## 6. List stability (desktop behavior; not in the fixtures)

These rules keep a row from moving under the user's pointer or keyboard.

- Members and offered agents SHOULD show without waiting for the directory.
- A shown row MUST NOT move while the query and the open chooser stay the same.
  New rows are added only at the bottom. Directory people come after the rows
  already shown.
- A row that becomes unavailable stays in place and is disabled. Enter and Tab
  MUST NOT select it or fall through to Send.
- A client MAY show at most 50 rows and ask the user to type more.
- A client SHOULD wait for a short typing pause (desktop: 200 ms) before a
  directory search. While a search runs, it SHOULD keep matching people from the
  last finished search. It MAY cache finished searches for the session. It MUST
  NOT cache failures or searches that find no one. A new opening of the chooser
  searches again for such a query.
- A finished search that reports no more pages holds every match for a longer
  query that starts with its query, because the relay matches names by prefix.
  A client MAY answer such a longer query from that page, filtered by section 3,
  with no search and no typing pause; the directory is then settled for it
  (section 5). A search that reported more pages, or failed, answers nothing
  beyond its own query; the listing shown for an empty query is not a name
  search and answers no query but its own; and an exact public key (Terms) is
  never answered this way. A retry searches afresh.
- A search refutes its query when it finds no one, reports no more pages, and
  the query contains a letter or digit. After that, a client MAY skip the
  directory search for a longer query that starts with the refuted query, and
  treat it as finding no one. It MUST NOT skip the search for an exact public
  key, because that is an author lookup that name prefixes cannot refute. A
  retry, or any new search, clears the refutation.

## 7. Sending to people outside the channel

In a stream, untyped channel or forum, the draft carries the decision for each
outside key, and sending never asks. The client MUST NOT open a prompt between
Send and publish for outside people: a second Enter typed while a send is slow
must never add anyone.

| Outside key | Shown before sending | On send |
| --- | --- | --- |
| The viewer's own agent, picked in this draft, when the viewer can add members and Undo is available | Nothing; its chip looks like any mention | Add it. Wait until the relay confirms membership. Then send with it as a recipient. Once the message is out, show "Added *name* to *channel*" with Undo. |
| Anyone else, including the viewer's own agent from a prefilled follow-up, a seeded draft or a plugin, when the viewer can add members | A muted chip and a row above the composer: "*name* isn't in this channel and won't be notified", with an "Add when I send" switch, off | Off: a reference. Nobody is added or notified. On: add them, wait until the relay confirms membership, then send with them as recipients. |
| Anyone, without add-member permission | A muted chip and the same row, which says "You can't add members here" and has no switch | A reference. |

Rules for the switch:

- Each outside person has their own switch, so a draft naming several can add
  some and not others.
- It starts off for every outside key: one the sender picks, one a plugin
  inserts, and one in a restored or older draft. The choice lives with the open
  draft only, is never saved, and is cleared when another revision of the
  draft replaces it.
- While a send prepares, the switches are disabled: the send already read them.
- Pointer and Space change it. Enter MUST NOT change it, in the composer or on
  the switch.
- Switched on, the chip returns to an ordinary mention's look. In a private
  channel the row warns that they will see its full history.

"The viewer's own agent" needs the viewer's agent sources, never a profile's
own agent flag: another person's agent, or a profile that claims to be one, is
decided like a person. When the agent read is incomplete, the send reads it
again first. A key it still does not list is decided like a person. "Picked in
this draft" means a trusted selection in the chooser; a follow-up prefill, a
draft seeded from history and a plugin's insertion are not picks, so a removed
agent is never added back by pressing Enter. A composer without the owner's
member roles, such as a detached huddle composer, cannot offer Undo, so its
own agents take the switch too.

Undo is offered only for an agent this send added, after its message is out:
an agent someone else added meanwhile gets no toast, and an Undo can't land
before the message that names the agent. Undo removes the agent and stops its
turn on that message through the same controls as Stop, local or hosted. For
a short while after Undo, a turn that starts late, because the mention was
still on its way, is stopped too. If the removal doesn't confirm, the agent
stays and nothing more is stopped. The agent may already have read the
channel by then.

If an addition fails, or the draft or its attachments change while additions
run, the client MUST stop, keep the draft and its switches, and show the error.
Agents already added stay added and get their toast. Member recipients in the
same message are notified as usual.

A sent message marks each key named only by a reference, so readers can tell
it notified nobody. A thread reply's copy in the channel is not marked: it
carries every name as a reference, including the people the reply notified.

In a DM, only agents can be added from a tag, in place, as its Access dialog
does. Each outside agent gets the same row and switch. Switched on, the row
reads "*name* will be added to this DM when you send. It will see the DM's full
history." The viewer's own agents take the switch too, because a DM add can't
be undone. The agents switched on are added together: the relay adds all of
them or none, and refuses the add if anyone named is a person. Where the DM
adds no one, such as the relay's moderation DM, a relay that doesn't add agents
in place, or a DM the viewer isn't in, the row says "You can't add members
here" and has no switch.

The client MUST NOT offer to add outside people in a DM: who joins a DM, and
with which history, is chosen in its Access dialog. It sends them as
references, which do not notify them. The chooser row says so before the user
picks the person. The draft says so too: the person's chip is muted, and a
notice above the composer names them. The notice has no control, because
nothing can be decided. A New message's composer does the same for anyone who
is not one of its recipients.

A Solo chat MUST NOT ask either, in any Solo chat composer. A composer that
invites agents adds the viewer's available agents that the draft names. Every
other outside key is a reference, as in a DM, and the chooser row says so
before the user picks the person. Classifying an unknown key as a reference
needs complete agent inventory evidence: until the agent read is complete, the
composer offers and accepts no outside key, so a row never calls the viewer's
own agent a reference, and the send refuses a reference if its read is
incomplete. A partial read still adds the agents it lists. A reference
addresses nobody, so it does not replace the toolbar's agents. The draft mutes
a reference's chip and names it in the same notice as a DM, in a New chat too.

Editing a message adds no recipients, so its composer shows neither the
outside row nor the notice.

An agent from the viewer's other communities (section 1, item 3) is not a
member here and cannot be added until it joins this community. It is not in
the outside row. A send that addresses one MUST ask a separate question:
"Bring *name* into *host*?". It says the same agent joins with its name, type
and settings, and that its memory, conversations and attention here start
separate. Its safe action, "Don't bring", has initial focus, so Enter never
brings an agent in. "Bring it here" joins the community (which also unarchives
the agent), adds the agent to the channel when the viewer can add members, and
then sends. Anything that did not carry over, or a failure, shows in the prompt
and keeps the draft. Declining or closing sends nothing and keeps the draft;
the agent never becomes a reference silently.

Adding a member before the send MUST NOT start an agent. The sent message is
what notifies it.

## 8. Tags (normative)

A kind 9 channel message (or its reply) carries:

- one `["p", key]` tag per recipient; and
- one `["mention", key]` tag per reference.

Each list MUST have unique, valid, lowercase keys, at most 32 per list. Every
recipient MUST be a member when the message is written. A writer MUST reject the
message instead of dropping or converting a bad key.

A reader:

- MUST treat each valid `p` key as an addressed mention;
- MUST treat each valid two-field `mention` key as a reference (it names the key
  for display, and MUST NOT notify or wake it);
- MUST NOT treat a three-field `mention` tag (for example
  `["mention", key, "agent-address"]`) as a reference. Other Buzz clients write
  that form next to a `p` tag as display metadata for an addressed agent;
- MUST ignore invalid keys and remove duplicates, keeping first-seen order; and
- MUST resolve names for both lists. A key in both lists is addressed.

### Group mentions (version 7)

Where the relay advertises the NIP-11 extension `buzz-mentionable-groups`, a
message may also mention a group. A group is mentionable when its relay-signed
kind 39000 carries a bare `["mentionable"]` flag; its handle is that
metadata's `["handle", h]` tag, never derived from its name.

A group is chosen as a person is: picking it from the choices, or Space or
closing punctuation after its exact handle (§5), inserts one chip that shows
`@<handle>` and carries the group's id. The choices offer a mentionable group
by its handle or name, ranked among teams, and never a handle two mentionable
groups share. Space selects a group only when the typed name is exactly its
handle, no other group's handle continues it, and no known person, agent or
team has or continues that name. Typed `@handle` text that wasn't chosen stays
text, as an unchosen name does (§3, §5). Editing a chip's text turns it back
into text. An edit, of a sent or a scheduled message, keeps the message's `g`
tags as it keeps its `p` tags, so it offers and selects no group. A scheduled
message keeps no chips, so when it is edited, rescheduled, sent now or
scheduled again, each kept group is checked again by id: still mentionable,
with its current members within the 32-recipient limit.

A writer:

- MUST add one `["g", <group channel id>]` per group chip, with `@<handle>`
  in the content, and MUST NOT add `p` tags for the group's members;
- MUST take `g` tags only from chips, never from `@handle` text;
- MUST, just before sending, read each chosen group's current relay-signed
  metadata and members with a strong read, and refuse the message, keeping
  the draft, when that read fails or finds either missing, when the group is
  no longer mentionable or has another handle, or when another mentionable
  group the read finds shares its handle;
- MUST check a message's groups again the same way when it publishes later
  (queued, retried or restored), and fail it as a failed `p` check does: the
  client keeps each chip's group id and handle with the queued message and
  re-checks both before it publishes, never the handle in the text, and fails
  a message whose `g` tags don't match the chips it kept;
- MUST count the union of its `p` recipients and the current members of every
  mentioned group, without duplicates, toward the 32-recipient limit, and
  reject the message instead of dropping a group; and
- MUST NOT write a `g` tag where the relay doesn't advertise the extension.

A reader:

- MUST treat a `g` tag naming a group the reader is in as an addressed
  mention of the reader, like a `p` tag naming them, except on the reader's
  own message;
- reads mentions addressed to its groups with `#g`, at parity with `#p`; and
- shows `@handle` as a group mention only when the message's `g` tag names
  that group and the handle names it unambiguously; otherwise the text stays
  text.

Group members who aren't in the channel or DM are shown as people outside it
are (§7), with one difference: the relay notifies a group's members wherever
they are, so the row never says they won't be notified. For the same reason,
in a public channel whose draft mentions a group, a person's own outside row
(§7) says they may still be notified through a group, and their chip isn't
muted: a group's roster may have changed since the client read it. In a
private channel or a DM, notifying needs membership, so the row says they
won't be notified, as before. A client shows one
row per mentioned group that has any: it names the group and how many of its
people aren't in the channel or DM. In a channel where the viewer can add
members, the row has an "Add when I send" switch, off by default; a DM has
none. With it on, the client adds those people at send, waits for the relay
to confirm each membership, and only then sends; a failed addition keeps the
draft. It adds only the people the row showed when the switch was turned on:
if send reads the group changed (someone new, or someone the row showed
gone), the client adds no one, shows the group as read, switches it off and
keeps the draft. With the switch off, or where the
viewer can't add members, no one is added.

## Conformance fixtures

[mention-rules.fixtures.json](mention-rules.fixtures.json) holds semantic inputs
and literal expected outputs. It has no signed events and no labels to compute:
each choice supplies its own label.

| Section | Tests |
| --- | --- |
| `matching` | Section 3. `expected` is the tier of `label` for `query` (0 to 3), or `null` when it does not match. |
| `peopleSearch` | Section 3 people search, with tier 4 on. `expected` is the tier (0 to 4), or `null`. Mention choosers must not match a case here that `matching` does not. |
| `ranking` | Sections 3 and 4. `expected` is the full ordered key list. |
| `space` | Section 5 exact name among one complete choice set. The local-first step is tested only in the desktop UI tests. `expected` is a key or `null`. |
| `query` | Section 2 syntax. `expected` is `{start, end, query}` or `null`. |
| `admission` | Section 2 multi-word rule. `expected` is a boolean. |
| `tags.write` | Section 8 writer. `expected` is the ordered `p` and `mention` tags, or an error class: `not_member`, `invalid`, or `too_many`. The sender is a member in addition to `members`. |
| `tags.read` | Section 8 reader. `expected` is `{mentions, references}`. |

Choice defaults: `label` is `name`, `aliases` is `[name]`, and `agent`, `owned`,
`attested` (owned only by a verified owner claim) and `managed` are false. `elsewhere` (the host of another community) is absent. `history` maps a key to recency (higher is newer).
`presence` maps a key to `online` or `away`; a missing key is unknown.

Section 6 and the decisions in section 7 are interaction rules. Test them with
client UI tests. The desktop tests are in
[solo-agents.test.tsx](solo-agents.test.tsx) and
`tests/browser/mention-rules.spec.mjs`.

Run the fixtures against the desktop code from the repository root:

```sh
bin/pnpm exec vitest run src/bundled/mentions/mention-ranking.test.ts \
  src/bundled/mentions/mention-query.test.ts \
  src/features/relay/fold.test.ts src/features/relay/mentions.test.ts
```

## Desktop adapter (informative)

- Choice set: [mention-candidates.ts](mention-candidates.ts)
  and [use-mention-choices.ts](use-mention-choices.ts). Directory pages come from
  [useMentionDirectory.ts](useMentionDirectory.ts).
- Matching, order, and Space: [mention-ranking.ts](mention-ranking.ts).
  A pending mention is decided by [resolve-space-mention.ts](resolve-space-mention.ts);
  the host holds and settles the chip in
  [MessageComposer.tsx](../../features/messages/MessageComposer.tsx).
- Query syntax: [mention-query.ts](mention-query.ts).
- Member names for Space (§5): the menu loads the whole roster in the background
  ([MentionCompletion.tsx](MentionCompletion.tsx)). The shared profile cache holds
  1,024 profiles; an open channel adds room for its roster, up to 10,240 in total
  ([profile-directory.ts](../../features/relay/profile-directory.ts)). Past that
  cap, a member whose name is not loaded, and not confirmed absent, keeps the
  local Space shortcut off until a read settles it. Selection after a complete
  directory search still applies (§5).
- Recipient admission (host): [mention-admission.ts](../../features/messages/mention-admission.ts).
  Explicit-choice recency (host): [mention-history.ts](../../features/messages/mention-history.ts).
- Outside-channel decisions (host): [useOutsideMentions.tsx](../../features/messages/useOutsideMentions.tsx);
  Undo for an added agent: [agent-add-undo.ts](../../features/messages/agent-add-undo.ts).
- Bring-into-community prompt (host): [useBringAgents.tsx](../../features/messages/useBringAgents.tsx).
- Tags: [messages.ts](../../features/relay/messages.ts) writes them, and
  [fold.ts](../../features/relay/fold.ts) reads them.

## Sources and precedents

- [Contextual identity names](../identity-naming/README.md): the structure and
  fixture style of this spec, and the source of labels.
- block/buzz, inspected at `20131488528e35e6c50f4ccdb0490a9135c28edf`:
  [message_tags.rs](https://github.com/block/buzz/blob/20131488528e35e6c50f4ccdb0490a9135c28edf/desktop/src-tauri/src/events/message_tags.rs)
  writes two-field `mention` reference tags and the three-field `agent-address`
  form. This contract uses the same shapes.
- block/buzz, inspected at `930b8bb800d8149ce29a881ba4c5d9f424580434`:
  [NonMemberMentionDialog.tsx](https://github.com/block/buzz/blob/930b8bb800d8149ce29a881ba4c5d9f424580434/desktop/src/features/messages/ui/NonMemberMentionDialog.tsx)
  was the source of the earlier section 7 prompt, which the draft decisions
  replace.

Keep one canonical spec and fixture set. Other clients can link here or vendor a
pinned version.
