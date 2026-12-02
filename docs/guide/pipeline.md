# Pipeline

[Guide home](README.md) · Previous: [Getting started](getting-started.md) · Next: [Resumes](resumes.md)

The pipeline holds every opportunity you track, from first sighting to a closed outcome.

## Stages

An opportunity moves through these stages:

| Stage      | Meaning                                            |
| ---------- | -------------------------------------------------- |
| New        | Found, not yet triaged                             |
| Interested | Worth pursuing                                     |
| Preparing  | Tailoring a resume, lining up a referral           |
| Applied    | Application sent                                   |
| In process | Screens and interviews                             |
| Offer      | An offer is on the table                           |
| Dismissed  | Not a fit (with a reason)                          |
| Closed     | Finished: accepted, rejected, withdrawn or ghosted |

Between New, Interested, Preparing, Applied, In process and Offer, an opportunity can move to
any earlier or later stage in one move, so a mistaken move is corrected directly, and the move
is recorded in its timeline. Any stage can move to Dismissed or Closed. Dismissed and Closed
are end states: moving out of one is an explicit **Reopen**, not an ordinary stage move. A move
the rules refuse says which stages are allowed.

## The board

**Pipeline** opens on the board: one column per stage, one card per opportunity. Use the
search box to filter by company, title or location, and the stage picker to show a single
stage. **Table** switches to a sortable table of the same opportunities.

- Move a card with its stage button (the menu lists only moves the stage rules allow), or
  drag it to another column.
- The `<>` button on a column header collapses it to a narrow strip with its count, and
  expands it again. Dismissed and Closed start collapsed. Collapsed columns are remembered per
  browser.
- The `x` on a card dismisses it.
- Keyboard: `j`/`k` select a card, `i` marks it Interested, `x` dismisses it, `Enter` opens
  it. Cards in collapsed columns are skipped.
- Move a card from the keyboard: focus it, press `Space` to pick it up, move with the arrow
  keys, and press `Space` (or `Enter`) to drop it. `Esc` cancels. A screen reader hears each
  step: "Picked up ...", "... is over the Offer column.", and then either "... was dropped on
  the Offer column." or, when the move is refused, "... was not moved." followed by the reason,
  the same one a mouse drop shows in its message. A move between New, Interested, Preparing,
  Applied, In process and Offer is never refused, so the refusal you can hear is a Dismissed or
  Closed card dropped on one of those columns: "Use Reopen to move a closed opportunity back to
  Interested." A drop within a column while the search box filters it is also announced as not
  moved, because cards cannot be reordered while a search is active. Cancelling is announced as
  "Moving ... was cancelled." A drop on Closed or Dismissed opens the reason dialog, so nothing
  has moved yet: it is announced as "... is waiting for a reason to move to the Closed column.
  Choose one in the dialog, or cancel to leave it where it is." Confirming the dialog is then
  announced as "... moved to the Closed column.", and cancelling it as "... was not moved.",
  with the card left where it was.
- A card Opportun thinks is a duplicate of one you already track carries a **Possible
  duplicate** badge. Open either card to resolve it.

![The pipeline board with the sidebar collapsed: Applied and In process expanded, and New, Interested, Preparing, Offer, Dismissed and Closed collapsed to strips](images/pipeline-kanban.png)

_The board with every column but Applied and In process collapsed to a strip. Each card's stage button opens the move menu._

## Create an opportunity

Click **New opportunity**. Company and title are required; the posting URL, location and
description (Markdown) are optional. It starts in New.

![The New opportunity dialog filled in for Initech, Staff Platform Engineer](images/opportunity-new.png)

_A role you found yourself. You can leave the description empty and fetch it later with Find posting._

Opportunities also arrive from other places: accepted discovery results
([Discovery](discovery.md)), targeted recruiter mail ([Inbox](inbox.md)), and imports
([Settings](settings.md#import-and-export)).

## Possible duplicates

Opportun matches a new opportunity against your live ones (any stage but Dismissed) by
company, title and location. The title match ignores seniority words such as Senior, Staff
and Principal at the start or end of a title, so "Staff Platform Engineer" and "Principal
Platform Engineer" at one company and location match. Creating one by hand that matches one
you already track asks you to confirm: **View the existing opportunity**, or **Create
anyway**. Accepting a matching
discovery result asks the same, and also offers **Attach to existing** (links the posting to
that opportunity instead of creating a new one).

Two opportunities are flagged as possible duplicates of each other when:

- You press **Create anyway**.
- You capture a job with the [browser extension](browser-extension.md) and it is kept apart
  from a matching opportunity (see below).
- An opportunity is created, or its company or title is edited, and it has the same company
  as one you track (allowing for variants such as "Inc.") and nearly the same title.
- A daily AI check decides that a less certain pair (same company, similar titles) is the
  same role. This needs AI to be set up.

Capturing a job that matches an opportunity you already track usually fills that opportunity
in, or joins it as [another posting of the same role](browser-extension.md#using-it). It is kept
apart instead when that opportunity is Closed or Dismissed and everything it came from (job alert
leads, accepted discovery results, earlier captures) is a different job on the same site, for
example two LinkedIn jobs with different job ids. The capture then gets an opportunity of its
own, and its timeline gets an entry, **Kept apart from a different LinkedIn posting**, naming
the other job and, if it has a posting link, linking to it. An opportunity whose title is at another
level (Staff against Principal) is another job too, whatever it came from: the entry is then **Kept apart
from a job at another level**. The other locations of the Discovery
card a capture completes are not kept apart: they are that opportunity's. Nor does a posting of another
location that is already on an opportunity (one Discovery linked, say) keep a capture of the role apart
from it. If a job at another level, or one that is over, is the only one in the way, a capture still goes to
an open opportunity of its own title in another city. An opportunity that came from
none of these, such as one you created by hand with the same title, is filled in as usual, even if you
gave it a posting link. A dismissed opportunity that a capture fills in comes back to Interested. If
the opportunity a capture is kept apart from is dismissed, the capture still gets its own
opportunity and the timeline entry, but no flag.

On the board, both flagged opportunities carry a **Possible duplicate** badge. Opening either
one shows a banner at the top naming the other, with **Merge** (the same merge the `...` menu
offers, already pointed at it) and **Not a duplicate**. Use **Merge** when they are the same
job, and **Not a duplicate** when they are two jobs you want to track separately. **Not a
duplicate** is remembered for that pair: it will not come back even if a later edit to either
opportunity would otherwise trigger the same match again.

## Stage moves that need a reason

Dismissing or closing asks for a reason before anything is saved. Cancel and the opportunity
stays where it was.

- **Dismiss** reasons: Seniority, Compensation, Location, Industry, Role fit, Company, Stale,
  Not interested, Duplicate, Other.
  Dismissal reasons feed discovery's prompt refinement (see
  [Discovery](discovery.md#dismissal-learning)).
- **Close** reasons: Accepted, Rejected, Withdrawn, Ghosted.
- Both take an optional note. The reason and note land on the timeline.

![The Dismiss opportunity dialog with Seniority chosen and a short note](images/stage-dismiss-reason.png)

_Dismissing asks why. The reason is kept with the opportunity and used to tune discovery._

## The opportunity page

Click a card's title to open it. The header has the stage control, a priority (High, Normal,
Low) and a `...` menu with **Merge into...** for duplicates (what happens to an application then:
[When its opportunity is merged](#when-its-opportunity-is-merged)). A possible-duplicate banner, when
there is one, sits above the tabs (see [Possible duplicates](#possible-duplicates)). Below are
five tabs.

### Timeline

A running log: stage changes, attached postings (**Also posted via ...**, with the location and the
link: one you attached, or
[another location Discovery found](discovery.md#a-job-already-in-your-pipeline)), referral asks, and
entries you add yourself
(Note, Meeting, Interview or Link, each with a title, details in Markdown and, for meetings
and interviews, participants and a time). The **Next steps** panel holds dated to-dos; ones
due within 7 days show on the dashboard.

### Details

The description, the posting link and facts (location, remote, compensation, source, date
added), plus attachments (files up to 20 MB each). **Edit description** and **Edit link**
change them by hand.

### Resume

The tab leads you through one resume flow for this opportunity, from choosing a base resume to
applying, and lists the resumes below it.

![The Resume tab: a flow card at step 3, Finish, for a tailored copy that is In review, with Mark as final and Keep tailoring, above the list of resumes](images/resume-flow-card.png)

_The Resume tab with a tailored copy In review._

**The card at the top**, **Resume for this application**, has four steps: **1 Base**, **2
Tailor**, **3 Finish** and **4 Apply**, with the current one outlined. Under them, a sentence says
where this opportunity is, then comes one filled button for the next action and, beneath it, a
quieter second one. On a phone the four steps become one line, "Step 3 of 4: Finish", and "All
four steps done" once an application is out.

What it shows depends on where you are:

| Where you are                                 | The sentence                                                  | Filled button                 | Quieter action                                                                  |
| --------------------------------------------- | ------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| No base resume yet                            | Add a base resume to start.                                   | **Register a base resume**    | **Attach a resume you already tailored**                                        |
| A base resume, nothing for this opportunity   | Choose the resume to start from (with the base resume picker) | **Create tailored copy**      | **Send a base resume as it is**                                                 |
| A tailored copy that is a Draft               | Tailor "_title_" for this role.                               | **Open and tailor**           | **It needs no changes: mark as final**                                          |
| A tailored copy that is In review             | Finished tailoring? (with its title, status and match score)  | **Mark as final**             | **Keep tailoring**                                                              |
| A Final copy, and assisted apply can start    | Ready to apply.                                               | **Apply on** _ATS_            | **Record that you sent it yourself**                                            |
| A Final copy, and assisted apply cannot start | The reason, or "Ready to send."                               | **Record that you sent it**   | A link to where the reason is fixed, where there is one                         |
| An application in progress                    | Where it is                                                   | **Continue your application** | None                                                                            |
| Sent                                          | "Sent: _title_ via _where_ on _date_."                        | None, nothing is owed         | **Tailor again for this opportunity**, or a link to a copy not sent yet (below) |

**Create tailored copy** copies the base resume you picked, names it from your template (see
[Resumes](resumes.md#create-a-tailored-copy)) and opens the copy's page to tailor it. **Mark as
final** is the existing status change, in place: the button keeps its name, a toast says "Marked
final", and a refused change says why inside the card. Where assisted apply is off, a Final copy
shows "Ready to send." and **Record that you sent it**, and nothing of assisted apply is named.

**Sending a base resume as it is** (for example through a job site's own apply flow) takes the
same steps without a copy. If the base is not Final yet, the card offers **Mark** _base_ **as
final**, and says this marks it final everywhere it is used. Then it offers **Apply on** _ATS_ or
**Record that you sent it**, with the reason when assisted apply cannot start. **Tailor a copy
instead** goes back to choosing. Nothing is stored except the base resume's status and the send.

**Tailor again.** Once an application or a send is recorded, or a copy of this opportunity is
marked Submitted (from **Change status** on the copy's page), the card says "Sent: ..." (for a
Submitted copy, "Sent: _title_ to _where_ on _date_.") and offers **Tailor again for this
opportunity**, which starts a new copy of a base resume (the one this opportunity's last copy came
from, when there is one) and says which. A Submitted copy counts as sent whether or not it is the
newest, so after you tailor again the card stays at "Sent". If you made another copy after sending
and it has gone nowhere yet, the card says so instead: it offers **Continue tailoring** _title_
while that copy is a Draft or In review, or a quiet **Record that you sent** _title_ once it is
Final, which is what you see with an older Submitted copy and a newer Final one.

**After an action** (registering a base resume, **Mark as final**, recording a send), focus moves
to the new sentence, and a status line read by screen readers says what happened and what is next,
for example "Marked final. Next: apply."

**Other ways to add a resume** is a collapsed section beside the list, open until you have a
tailored copy (and while you are sending a base resume as it is), closed from then on, and you can
open or close it yourself. It holds **Attach an existing
resume** and **Attach a new document**. **Attach an existing resume** links one already registered
elsewhere in Opportun; **Attach a new document** registers and attaches a document not yet in
Opportun in one step. There is no separate **Create tailored copy** card: it is a button in the card at the top.

**Resumes for this opportunity**, the list below the card, shows each resume once, with its kind
(Tailored or Base resume), its status and when it was last updated. Each attached resume has its
own **Remove** _title_ **from this opportunity** (detach: the link is cleared, nothing else
changes, and it's free to attach elsewhere) and **Delete** (the same rule as the Resumes page: a
hard delete, except a submitted resume is archived instead). Its sends for this opportunity are
listed inside it, one line each ("Sent via Greenhouse on _date_"), with **View application** when
the send was an application made through assisted apply. The file that was sent is kept with that
application, on its own page.

A base resume is never attached. Pick one under **Attach an existing resume** and it offers
**Record as sent** instead: say how you sent it (for example "Indeed") and on what day. It is
then listed here as a **Base resume** with that send, and the resume itself does not change, so
the same base can be recorded for other opportunities and still tailored from. Each send has
its own remove control, which removes only that record. See [Resumes](resumes.md).

### Communications

Every message linked to this opportunity, with the same actions as the inbox (open, change
link, reclassify, accept a suggested stage). See [Inbox](inbox.md). The newest message is at the
top; **Newest** at the top right switches to oldest first and back. Each time you open the
opportunity it starts newest first again.

A thread of more than 200 messages shows 200 at a time, in the order you chose, with a line
such as "Showing the newest 200 of 205 messages." **Show 5 more** (or up to 200 more) adds the
next ones below. If the number of linked messages changes while you read, the tab notices when
it adds the next ones and loads them all again. A message is never shown twice.

### Referrals

Contacts who could refer you, ranked by the AI, and the asks you have made. See
[Network](network.md#referrals).

### Assisted apply

Assisted apply is on unless the person running your server turned it off (`OPPORTUN_SUBMISSIONS=0`,
in the [install guide](../install.md#4-configuration-reference)). It is on for the demo too, with
limits on its shared accounts: see [Try assisted apply on the demo](#try-assisted-apply-on-the-demo).
Where it is on, the opportunity has an **Assisted apply** panel beside the tabs. You can confirm
only so many reviews in 24 hours; see
[Applications and the review limit](settings.md#applications-and-the-review-limit).
Before you apply, it offers **Apply on _ATS_** when the posting is confirmed and is on a
recognised application system (Greenhouse, Lever or Ashby; Workday as a handoff only), its stage
is Interested, Preparing or Applied, and you have a resume marked Final (not on a shared demo
account, where an application carries no resume). When one of these is missing, the panel says
which. **Apply** takes you through the resume, your details and your answers, then one review of
everything. **Confirm review and open** opens the real application
form in a new tab. Opportun never submits anything: you press the site's own Submit button.

A Greenhouse job can sit on the company's own careers page, with a link that ends in
`?gh_jid=` and a number. Opportun does not take that link as Greenhouse on sight. The panel says
"This looks like a Greenhouse job on the company's own careers page. Find the posting on
Greenhouse to apply with assisted apply." and has a **Find posting** button under it (see
[Find a posting](#find-a-posting)). Once Greenhouse's own API shows that the job is on one of
the company's boards, the opportunity is recognised as Greenhouse. **Apply** is then offered
under the same conditions as for any other job (the posting confirmed, the stage, a Final resume),
and the review opens that board's page for the job, never the careers page.

#### Your details when you apply

The **Details** step opens already filled with what Opportun holds for you, field by field (on a
shared demo account it starts empty, with nothing to save to the profile: see
[Try assisted apply on the demo](#try-assisted-apply-on-the-demo)):

1. your profile: **Settings > Profile**, and its **Application details** card for first and
   last name, phone country code, school, degree, how you heard about the role, LinkedIn
   profile, website and links;
2. your account, for Email (your sign-in email) and Full name (your display name) only;
3. the same field of the application you reviewed most recently, to any company.

The first of these that holds a field fills it. LinkedIn profile also comes from your profile's
links when exactly one of them is on linkedin.com, and Links from your profile's links. A full
name is never split into first and last name, and Website is never guessed. A value that does
not pass today's checks is not filled in, and the step names it.

Under each value the step says where it came from: "From your profile", "From your account" or
"From your application to _Company_, _date_". A field whose value is not what your profile holds
says **Not in your profile** or **Differs from your profile**, with a **Save to my profile** tick,
off by default. Changes you make on the step apply to this application only. To keep one for
next time, tick **Save to my profile** before **Next: Review**: the application and your profile
are saved together. On a field you emptied, the tick reads **Remove from my profile**.

Phone country code, Location (city), School, Degree and "How did you hear about this role?" are
usually lists on the employer's form (School and Degree are the form's first education entry). Write each as the form's list shows it ("United States",
not "USA"). Phone country code is the country your phone number belongs to, not where you live.
On a Greenhouse form the browser extension chooses the one option that reads exactly as your
value, and leaves the list for you when none does, or when more than one does. It fills
Location (city) and how you heard where the form asks them as a text question with the same
label.

#### Finish on the application site

The last step, **Finish on the application site**, says what to do on that tab:

- **Where the browser extension can fill the form** (a Greenhouse form on Greenhouse's own
  pages, which includes a job from a careers page once Find posting has recognised it and the
  review opened its Greenhouse page, and an extension token with the **Assisted apply**
  permission): go to the form's tab, click the Opportun icon in the toolbar,
  then press **Fill in this application**. The review step says this too, under the button that
  opens the form. Check every field (the extension lists what it filled and what it left for
  you), then press the site's own Submit. See
  [Browser extension](browser-extension.md#filling-an-application-assisted-apply).
- **Otherwise:** fill in the form yourself, copying from **Your details to copy**, with a link
  to **Settings > Integrations > Extensions and Connectors**, where the extension is set up.

**Your details to copy** stays below either way. When you are done, tell Opportun: **I submitted
it** or **I did not submit it**.

#### When its opportunity is merged

An application moves with its opportunity when you merge that into another one, and keeps the form
it goes to. Before you merge, Opportun says what becomes of it:

- **A draft, or reviewed and not opened yet:** it has to be reviewed again. The panel and the review
  step say "Its opportunity was merged into this one." until you do.
- **Already open on the employer's site:** the browser extension no longer fills it, as what you
  reviewed was for the merged one, and the panel and the last step say so. Record what became of it
  as always: **I submitted it** or **I did not submit it**. Or finish the form yourself, from **Your
  details to copy**. To have it filled, press **Review it again**: it becomes a draft with your
  details and answers kept, and you review and open it once more. If you have already submitted it,
  press **I submitted it** instead: a draft that was opened before says when, so you don't send it
  twice.

An application step of the merged opportunity left open in another tab goes to the same step on the
kept one.
Where the kept one's posting is another job, the application says that the posting changed, as it
does when you change the link yourself.

#### After you apply

Once you have applied (Submitted, Confirmed, No confirmation seen or ATS refused), the panel
leads with that: the status, when you applied and through which site (and when it was
confirmed), and **View application**. For an application with no confirmation yet it asks what
happened since. **Apply again** stays available as a link, with one line on when to use it: only
if the first application did not go through, or the employer asked you to. The apply flow then
asks for the reason.

#### Try assisted apply on the demo

The demo has two kinds of account:

- **A shared account**, one of the logins the demo's owner hands out: everyone invited signs in to
  the same few accounts, and they are reset every night.
- **A dedicated account**, made by the demo's owner for one person. It works as on any server
  (everything in this section above applies), and it is not reset.

On a shared account, assisted apply fills a real application with your own details only, never
with the demo's invented ones:

1. **Add the job you want to apply to.** The demo's own opportunities are invented, so none of them
   has a real form. Create an opportunity with the job's posting link (**New opportunity**) and
   press **Find posting** on its Details tab (see [Find a posting](#find-a-posting)), or capture
   it with the [browser extension](browser-extension.md). Move it to Interested. The panel offers
   **Apply on** _ATS_ once the posting is confirmed on a recognised application system.
2. **Set up the browser extension** under **Settings > Integrations > Extensions and Connectors**:
   download it from the demo, load it in your browser, and pair it with a token that has the
   **Assisted apply** permission (see [Browser extension](browser-extension.md#setting-it-up)).
   Pair it in the session you apply from: an extension paired in an earlier sign-in is not given
   your new application.
3. **Apply.** The resume step attaches none: every resume on a shared account is the demo's own,
   so you attach your own on the employer's form. **Your details** starts empty: type in your
   own. Nothing is saved to the profile, so the step has no **Save to my profile** ticks.
4. **Review and open.** A value that came with the demo (such as the account's own name or email)
   is refused here, by field: "_Field_: this value came with the demo. Enter your own, or leave the
   field empty. Nothing was opened." **Change your details** takes you back to fix it.
5. **Fill and submit on the form's tab,** with the extension, as in
   [Finish on the application site](#finish-on-the-application-site). Attach your own resume there,
   and press the site's Submit yourself.

A shared account is shared: a plain warning on each step where you enter something says so.
Everyone signed in to it can read your application until the nightly reset clears it, and any of
them can cancel it. Only you (your session) can change, review or hand it off, and only your
extension is given it.

## Find a posting

An opportunity created from an email or an import often has no description. On the Details
tab, **Find posting** looks for one:

1. First, if the opportunity's own posting link is a careers page link with a numeric
   `?gh_jid=` and the opportunity is not yet recognised as Greenhouse, that job on the company's
   own Greenhouse boards. Finding it there is what recognises the opportunity as Greenhouse, and
   it comes ahead of any message link or title match.
2. Then, a job board link in a message already linked to the opportunity.
3. Then, the company's job board (detected first if Opportun does not know it yet).

When the careers link names a job that the company's boards do not hold, Find posting never
attaches another posting by itself: anything it finds is offered to choose from. If you wrote the
description yourself, Find posting leaves it as it is and only recognises the job, with Greenhouse's
API checking the company's known boards (at most three); it says "Recognised on Greenhouse", or
that the job was not found on a Greenhouse board known for this company. Saving a new posting link of
this kind with **Edit link** runs the same check. Opportun asks nothing of Greenhouse when an
opportunity is created or its mail is read.

From the Apply panel, the **Find posting** button always answers, in a line under it. Which line
depends on what the search found:

- "Posting attached." when it attached a posting.
- On a posting that was already confirmed, which the button reads again: "Nothing changed: the
  posting matches the company's board.", or "Nothing changed. Your own description was kept." when
  you wrote the description; "Posting updated from the board." or, with your own description
  kept, "Posting updated from the board. Your own description was kept."
- "Recognised on Greenhouse." when it recognised the job without attaching anything.
- "This posting was confirmed already. This page is up to date now." when a background check
  confirmed it while the page was open.
- "Several postings could be this job. Choose it on the Details tab.", or, when exactly one is
  offered, "A posting on the company's board could be this job. Check it on the Details tab."
- "This job was not found on the company's board. Paste the posting on the Details tab."
- "The company's board couldn't be read just now, so nothing was checked. Try Find posting
  again."
- "No job board is known for this company. Paste the posting on the Details tab."
- When you wrote the description yourself and no known board holds the job: "This job was not
  found on a Greenhouse board known for this company. Check the posting link on the Details tab."

When a board was read only in part, its note follows the sentence. The line goes when it is no
longer true of the opportunity: on the next press, when a background check has ended since, or
when the posting's state or link is no longer what the answer left.

One confident match is attached straight away. Several are listed for you to pick from, with
a search box over the whole board. If no board is reachable, paste the posting link or the
description text instead. LinkedIn and Indeed links are never fetched: paste the text, or use
the [capture extension](discovery.md#capture-a-posting-yourself).

If you change the company, the title or the posting link while Opportun is looking, nothing found for the
old ones is used, and what you saved stays. Find posting says so and can be pressed again; a background
check ends as one that did not finish, with **Try again**. The timeline has "Posting check stopped: the
opportunity changed", naming what changed. A posting picked from a list that was found before the change is
refused too; a link or text you add by hand is not. Nothing is searched again by itself. Where two
searches of one posting overlap (a background check, **Find posting**, **Re-derive from capture**), the first
to finish stands: the other says that the posting is confirmed already or that another search finished
meanwhile, or leaves it as it is. Renaming the
company on its own page changes nothing here. **Confirm** asks you to check the company and the
link first if one was changed while you confirmed.

A large Workday board (see [install guide section
8](../install.md#8-attaching-a-posting-to-an-opportunity)) is read only in part: a note says
so, "Large Workday board: showing the first N of M postings", and invites you to paste the
link or text if your posting is not among them. The note shows next to the candidates, and,
if a single confident match was attached straight away on a board read only in part, it is
kept on the opportunity's timeline too, since that caveat stays true long after the toast
confirming the attach is gone.

If Find posting cannot read the company's board, or could not finish looking for one, the Details
tab says "Couldn't read the company's board just now, so nothing was checked." in one notice, with
**Try again** and **Add by hand** (the second opens "Add the posting", for a posting link or pasted text, with no
search, since there is no board that was read to search; a confirmed posting has nothing to add,
so it is not offered there). It stands in for the state's own line,
so there is one notice and one **Try again**; the state's **Confirm** stays beside it when the
state offers one. While a background check runs, only "Checking the company's job board for this
posting." shows. The notice goes when a check ends or you attach or confirm a posting. A company
whose board could not be looked for is not reported as having no board.

Once a posting is confirmed, the Details tab says "Matched on the company's board." (or
"Confirmed by you.") with a **Refetch** button, which asks first and then runs the search again.
What it says afterwards depends on what changed:

- **Something changed:** "Posting updated", "Updated from the board:" followed by what changed,
  from the posting link, the job on the board, the description, the location, remote and the
  compensation note, and "Your own description was kept." when yours was not replaced. The
  timeline records it, naming the description and the facts it took.
- **Nothing changed:** "Nothing changed", with "The posting matches the company's board.", or,
  when your own description was kept, "Your own description was kept." (a description of yours is
  kept without being compared with the board's, so it is not said to match). Nothing is added to
  the timeline.

A Refetch is not your confirmation: when it changes nothing or keeps your description, the
posting stays as it was, matched or confirmed by you. One that changes anything while the description is
not yours counts as matched. A row you pick yourself is always recorded on the timeline.

The description is stored as text, so it survives the posting being taken down. A description
you wrote or edited yourself is not overwritten unless you agree to it; one Opportun wrote, such as
the page text from a browser capture, is replaced by the posting it was standing in for. A description
you save while Opportun is looking the posting up, attaching it, or re-deriving from the captured
page is kept, and you are told. So is one you saved in another tab, when the page that asks to replace
your description does not show it yet.

For a job a recruiter wrote to you about, Opportun reads the company's careers page to fill in what the
opportunity lacks. What you save meanwhile is kept there too (the description, link, location, remote and
pay), and the note on the timeline names what was filled.

An opportunity captured with the [browser extension](browser-extension.md) runs this search on
its own, in the background. When it cannot settle the result it changes nothing and says so:
a note on the Details tab, and a **Posting unconfirmed** mark on the opportunity's card on the
board, so you can see it without opening anything. The note carries the button that resolves
it. If a description you edited yourself is the reason it stopped, the timeline says "Posting check:
description kept", and **Review board copy** and **Find posting** ask "Replace your description?"
before they look the board copy up: if it is found, it takes your description's place, and your edit
can't be recovered. A posting you add by hand there asks the same. **Find posting** under Assisted
apply never replaces it.

![The Details tab after Find posting attached a Greenhouse posting, with a Posting attached toast](images/opportunity-details-posting.png)

_Find posting matched the role on the company's Greenhouse board and stored its description and pay range._

More detail, including Workday links: [install guide section 8](../install.md#8-attaching-a-posting-to-an-opportunity).

<!-- nav:bottom -->

---

| [← Getting started](getting-started.md) | [Guide home](README.md) | [Resumes →](resumes.md) |
| :-------------------------------------- | :---------------------: | ----------------------: |
