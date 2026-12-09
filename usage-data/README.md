# Concord Usage Data

Every month, Concord publishes a fresh snapshot of how its products are used: the last 24 months of activity logs from CODAP, SageModeler, the Activity Player, CLUE, Geniventure, the Class Dashboard and other browser products, together with an anonymized copy of the Learn Portal and LARA authoring databases. It is there so that anyone at Concord can answer a usage question themselves, usually by asking Claude, without waiting on an engineer.

## Why it exists

Questions about usage come up all the time: a funder wants to know how many students used a curriculum, a grant proposal needs reach numbers, a product team wants to know which CODAP plugins people actually use. Until now each one meant an engineer copying logs by hand, exporting databases and building a one-off dataset. Answering one recent funder request took days of engineering time and a temporary server.

The usage data turns that into something that runs by itself. On the 1st of every month a job rebuilds the files from scratch and replaces the previous month's, so the data is never more than about a month old and everyone works from the same numbers.

## What is in it

- **What people did in our products.** Every event our browser products logged over the last 24 months: hundreds of millions of them, grouped into millions of sessions (`manifest.json` beside the files has this month's exact counts) (one session is one page load of a product). This answers questions like how many sessions each product had, how long they lasted, and what people did in them.
- **Who used it, and where.** A copy of the Learn Portal and LARA authoring databases: classes, schools, teachers, students, assignments and activities. This answers questions like how many students and classes used an activity, in which states and school years.

The two are linked, so a session in the logs can be tied to the portal class and school it came from when the student launched it from the portal.

## What has been removed, and why it still stays in-house

The data is anonymized. Usernames, emails and logins are removed, learner keys are replaced by one-way hashes, and the portal and LARA copy holds no student or teacher names or free text. Names of private projects, cohorts and activities are replaced by a placeholder such as "Admin Project 12"; public ones are kept.

It must still stay on Concord machines. The logs keep whatever text the products logged, such as typed values and document names, and that text could possibly identify a student or teacher.

## Getting access

Ask Doug Martin or Scott Cytacki to add you to the `usage-data` group in AWS. The files are in `s3://cc-alldata/usage-data/`, and the `README.md` there walks through the rest: downloading the files (or querying them where they are, without downloading), checking them, and installing DuckDB, the free database program that reads them.

## Asking Claude

Claude is the easiest way in. It reads `DATA-GUIDE.md`, which gives it the tables, the definitions and tested queries, so its answers follow the same rules each time.

### Setting up

You don't need to download anything first. The files are always at the same addresses, so Claude can set itself up from them. You need your AWS access key set up (see Getting access), and Claude needs to be able to run commands on your computer, as Claude Code can. Open an empty folder in Claude and paste:

> I want to answer questions from Concord's usage data without downloading the database files. With the AWS CLI and my AWS credentials, copy `s3://cc-alldata/usage-data/README.md` and `s3://cc-alldata/usage-data/DATA-GUIDE.md` into this folder and read both. Install DuckDB if it isn't installed. Then attach `s3://cc-alldata/usage-data/logs-24mo.duckdb` and `s3://cc-alldata/usage-data/portal-lara.duckdb` in place, as the README's "Or query the files where they are" section shows, and run the guide's "Helper macros" block. Don't download the database files. Answer from the `sessions` table and the portal and LARA tables where you can. Query the `events` table only over a few days at most, filtered on `timestamp`. If a question needs more of `events` than that, don't run it: tell me it is too large to query over the network and should be done on downloaded copies of the files, as the README's download steps show. If you're not sure, ask me first. When you're set up, tell me which snapshot you have and wait for my question.

Then ask your questions in the same conversation.

If you have already downloaded the files, open the folder holding them in Claude instead, and ask Claude to read `DATA-GUIDE.md` before answering.

### Questions to start with

**Reach**
- "How many students used the Activity Player in each school year, by US state?"
- "How many active students and classes were there each month, and in each school year?"
- "Which assignments reached the most students in the last 12 months?"
- "How many portal students used each product in the last 12 months?"

**Products**
- "How many sessions did each product have per month over the last 12 months?"
- "How many CODAP v3 sessions were there each month, and what share did something beyond loading a document?"
- "What is the median active session length for each product?"
- "Which products were shown inside the Activity Player last month?"

**Inside a product**
- "Which CODAP plugins were used most last month?"
- "Which CODAP components (tables, graphs, maps and so on) did people create last month?"
- "How many Activity Player sessions reached an activity's end page last month?"
- "Which Activity Player pages were visited most last month?"

Ask Claude to show you the SQL it ran, and check its answer against the guide's definitions.

## Things to know before you quote a number

- **A session is one page load.** Someone who reloads the page starts a new session, and sessions are counted in the month of their first event. Teacher sessions are usually left out.
- **An active student is one who pressed Run** on an assignment in the portal that month. Concord's own accounts, admins and teacher preview students are left out, though that exclusion is approximate.
- **Months are UTC** and school years run August to July.
- **The portal data covers all time; the logs cover 24 months.** Compare them only over the same months.
- **Most use has no location.** Anonymous use, outside a portal class, carries no school or state.
- **Products can't simply be added up.** A CODAP document shown inside the Activity Player counts as an Activity Player session and as a CODAP session.
- **The Class Dashboard only logs where logging is turned on,** so its numbers undercount.
- **Some products are newer than the window,** so their early months are empty.

## For developers

To write SQL yourself, follow the `README.md` beside the files: it shows how to open both files in DuckDB, downloaded or in place on S3. `DATA-GUIDE.md` documents every table and column, how the files join, and the tested sample queries the questions above are based on. The job that builds the files is in this folder; [OPERATIONS.md](OPERATIONS.md) covers building, deploying and running it.
