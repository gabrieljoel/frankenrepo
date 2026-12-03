<p align="center">
  <img src="assets/banner.svg" width="100%" alt="frankenrepo. Patch, the mascot, waves next to the line: Agents do the work. Humans sign for it. Five linked tiles show the life of a change: open, work, evidence, review, you sign.">
</p>

<h3 align="center">Change control for AI agents, inside your git repo.<br>A person signs every approval.</h3>

<p align="center">
  frankenrepo is a repo template for Claude Code. Its engine, <code>./franken</code>, writes a record of each change while the agents work, and refuses an approval without evidence of exactly the files being approved.
</p>

<p align="center">
  <a href="CLAUDE.md"><img src="assets/badge-claude-code.svg" alt="built for: Claude Code"></a>
  <a href="package.json"><img src="assets/badge-node.svg" alt="node: 20 or later"></a>
  <a href="package.json"><img src="assets/badge-dependencies.svg" alt="dependencies: zero"></a>
  <a href="LICENSE"><img src="assets/badge-license.svg" alt="license: MIT"></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#why">Why</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#how-a-change-moves">How a change moves</a> ·
  <a href="#the-control-room">Control room</a> ·
  <a href="#the-four-tiers">Tiers</a> ·
  <a href="#what-is-enforced-and-what-is-not">What is enforced</a>
</p>

<br>

> [!NOTE]
> **Early days: version 0.1.0.** frankenrepo is a skeleton, not a certified quality system. The engine's tests pass on Node 20 and 26, but the `qms` gate and the GitHub ruleset have not run on GitHub yet, the hooks were tested on simulated input, and no clause in the reference library has been checked by a human against the licensed text. The template's own build is recorded as CR-0001, and `./franken status CR-0001` shows where it stands. Read [What is enforced, and what is not](#what-is-enforced-and-what-is-not) before you rely on it.

<p align="center">
  <img src="assets/screenshots/inbox.png" width="100%" alt="The control room's Inbox on the demo project: four items wait for a person, each with the command to run, above a list of changes waiting on an agent.">
  <br>
  <sub>The control room on the built-in demo, a simulated company: <code>./franken demo --open</code>. Its people, signatures and dates are made up.</sub>
</p>

## Quick start

You need Node 20 or later and git. There is nothing to install. Clone the repo, then run these from its folder:

```bash
./franken status                 # what needs attention now
./franken demo --open            # a simulated company: 12 weeks, 30 changes, opened in the control room
./franken dashboard --open       # the control room for this repo
./franken help                   # every command
npm test                         # the engine's tests
```

To walk one change through every gate, follow [A change, start to finish](#a-change-start-to-finish) in a throwaway project.

## Why

frankenrepo began as a design call, in Spanish. Statements from the call's auto-transcript are in this repo's human record, word for word, as [`HR-0001`](qms/human-record/HR-0001.jsonl). All 18 requirements of the template's own change record, CR-0001, cite statements from that call or from the directives given during the build (`HR-0002`). The quotes below are translated, and the Spanish is at the end of this section.

The work already had a shape: *"plan, edit, check, fix"* (HS-0003), then *"send other independent [agents], skeptics, to question everything it said, to see whether it's true or not"* (HS-0004). The record came from regulated work: *"If you work at a pharmaceutical company, you have to write a really long document stating the methodology of the change. You know, just in case I get an audit or something like that"* (HS-0009).

> *"I think [something] key is going to be verification, a lot of verification, and that it has historical change ledgers. Because if you mess up, and I will, it has to be able to tell when it happened and how to fix it."* <sub>HS-0018</sub>

frankenrepo keeps that ledger in the repo, in plain JSON Lines files that git already tracks. Change records and the human record are hash-chained and only grow, and `./franken check --base` compares them with the base branch, so an entry rewritten after the fact fails the check. Requests from the call, and the part of the template that answers each:

<table>
  <tr>
    <th width="50%" align="left">On the call (translated)</th>
    <th align="left">In the repo</th>
  </tr>
  <tr>
    <td valign="top"><i>"(…) every change has to have a reasoning, an explanation, and show its verification and why."</i><br><sub>HS-0019</sub></td>
    <td valign="top">A change record that holds the reason, requirements, risk, plan, work, evidence and reviews, all written by the engine.</td>
  </tr>
  <tr>
    <td valign="top"><i>"(…) If the person doesn't define the requirements well, you can't make the change, because it makes no sense to go through all that work."</i><br><sub>HS-0016</sub></td>
    <td valign="top"><code>./franken work</code> is refused until the change is defined well enough for its tier.</td>
  </tr>
  <tr>
    <td valign="top"><i>"(…) send other independent [agents], skeptics, to question everything it said, to see whether it's true or not."</i><br><sub>HS-0004</sub></td>
    <td valign="top">Review by someone who did not do the work, such as the <code>skeptic</code> agent. A rejection stands until the same reviewer records a later approve or reject in the same lens.</td>
  </tr>
  <tr>
    <td valign="top"><i>"(…) if, say, [the agents] create everything for you, you should always be the author of the signature in the end."</i><br><sub>HS-0023</sub></td>
    <td valign="top">Signing is a person's job: <code>./franken sign</code> refuses a process that declares an agent or has no terminal.</td>
  </tr>
  <tr>
    <td valign="top"><i>"A record with traceability that this really is 100% human (…) this is what I actually said, and then (…) when Opus 6 comes out, I can review the whole repo again based on what I said."</i><br><sub>HS-0028</sub></td>
    <td valign="top">The human record: what people said, word for word. A statement someone else wrote down stays unattested until a registered signer attests it. Requirements cite the statements, and the <code>reverify</code> workflow re-checks the repo against them with the current model.</td>
  </tr>
  <tr>
    <td valign="top"><i>"Some kind of human verification that is easy (…) some visualization, maybe an HTML (…) without having to sit down and read a [huge tome]."</i><br><sub>HS-0022</sub></td>
    <td valign="top">The control room: one HTML file that opens offline.</td>
  </tr>
  <tr>
    <td valign="top"><i>"(…) but if you're doing a project that is [less] complicated, to run the lights in my house, you know, that same skeleton can be used, but you don't have to keep a trace of all the changes that happen. The load can be much lower."</i><br><sub>HS-0017</sub></td>
    <td valign="top">Four tiers on one skeleton, from T0 for the lights at home to T3 for a GxP system.</td>
  </tr>
  <tr>
    <td valign="top"><i>"With those references you always have to say: ah, it's in part 4 of annex 2."</i><br><sub>HS-0025</sub></td>
    <td valign="top">A reference library of 108 clause-level pointers into 12 standards, each with its verification status.</td>
  </tr>
  <tr>
    <td valign="top"><i>"We'd have to define [agents] with roles, as if it were an organization (…) The marketing director."</i><br><sub>HS-0033</sub></td>
    <td valign="top">An org of 18 agents in five departments, with directors and their reports.</td>
  </tr>
  <tr>
    <td valign="top"><i>"(…) a UI so we can hit plus and add to the workflow if needed."</i><br><sub>HS-0026</sub></td>
    <td valign="top">The workflow builder in the control room: a plus button inserts a step.</td>
  </tr>
  <tr>
    <td valign="top"><i>"This agent rejected all these workflows (…) you look at which agent is messing it up. Then it gets refined."</i><br><sub>HS-0030</sub></td>
    <td valign="top">The Audit view shows which agents get rejected, and the <code>agent-performance-review</code> workflow proposes instruction changes for a person to approve.</td>
  </tr>
  <tr>
    <td valign="top"><i>"What the sessions are being spent on, what the [tokens] are being spent on, in which department, so the CEO can critique: look, is this really the best use of your time?"</i><br><sub>HS-0035</sub></td>
    <td valign="top">The Allocation view shows where the effort goes, and the <code>allocation-critique</code> workflow has the chief of staff judge it against the project's stage.</td>
  </tr>
</table>

The name came from the call too: *"spin up a frankenstein repo, invent a project now and try to run it"* <sub>HS-0006</sub>.

<details>
<summary>The quotes in the original Spanish</summary>

<br>

From the auto-transcript, as recorded in `HR-0001`. "(…)" marks words left out, and `./franken human list HR-0001` prints every statement in full.

- **HS-0003**: "Como que tiene diferentes fases, como que planificar, editar, chequear, arreglar."
- **HS-0004**: "Después como que hacen sus findings y entonces mandar otra gente independiente skeptic para cuestionar todo lo que dijo, a ver si es verdad o no."
- **HS-0006**: "(…) tirar un repo frankenstein ahora inventarse un proyecto y tratar de correrlo (…)"
- **HS-0009**: "si tú trabajas en una farmacéutica, tú tienes que hacer un documento súper extenso. Diciendo la metodología del cambio. Entiendes, por si acaso tengo una auditoría o algo así."
- **HS-0016**: "(…) Si la persona no te define bien los requisitos, tú no puedes hacer el cambio porque no tiene sentido pasar por todo ese trabajo,¿entiendes?"
- **HS-0017**: "(…) pero si uno está haciendo un proyecto que es más complicado para que me corra las luces de la casa entiendes ese mismo esqueleto se puede usar bueno pero no tienes que mantener trace periodo todos los cambios que ocurren el load puede ser mucho menor (…)"
- **HS-0018**: "Creo que salgo clave va a ser como Verificación, o sea, mucha verificación O sea, y que tenga un Unos ledgers de cambio historico. Porque si mete la pata. Que la voy a meter. Tiene que poder saber cuándo ocurrió y cómo arreglarlo. (…)"
- **HS-0019**: "Comportar igual, o sea, como que cada cambio tiene que tener un reasoning, una explicación, un que haya mostrado su verificación y por qué."
- **HS-0022**: "Y entonces, como que tiene que tener algún tipo de verificación humana que sea fácil. Así que no debe ser demasiado verboso. Como que debe tener como que alguna visualización, quizás un HTML, quizás unas imágenes que tú puedas como que verificar que hace sentido lo que está diciendo, sin tener que ponerte a leer un mega más motreto."
- **HS-0023**: "(…) Como que sea la accountabilidad, que si por ejemplo la gente te crea todo, que siempre tú al final sea el author of the signature,¿verdad? (…)"
- **HS-0025**: "Y esas referencias tú siempre tienes que decir, ah, está en la parte 4 del anexo 2, entiendes, como que y eso es lo que te ayuda a definir los planes."
- **HS-0026**: "(…) para el agent build workflow que nos haga un UI para nosotros poder darle plus y añadir al workflow si hace falta. (…)"
- **HS-0028**: "record con traceability de que esto sí que es 100% humano (…) o sea esto es lo que yo dije de verdad y entonces igual o sea como que cuando saque a Opus 6 pues puedo revisar todo el repo de nuevo basado en lo que yo dije"
- **HS-0030**: "X persona aprobó 4 workflows. Estos agents, todos los workflows fueron aprobados. Este agent reject todos estos workflows. Porque entonces uno va a la sección de C JSON y mira cuál es el agent que lo está cagando. Entonces se refina."
- **HS-0033**: "Habría que hacer un definirlo a gente con roles, como si fuese una organización, entiendes. El director de marketing. (…)"
- **HS-0035**: "O sea, como que básicamente en qué carro se están gastando las sesiones, en qué se están gastando los tobis, en qué departamento, entonces como que el CEO critique, como que mira, de verdad este es el mejor uso de tu tiempo."

</details>

## What you get

One folder holds a QMS (change control, approvals, written procedures), an LLM wiki, an org of agents, workflows and the code. A small engine, `./franken`, enforces the rules: it records no work before the change is defined, no approval without evidence of exactly the files being approved (and from T2, an independent review of them), and no signature from a process that declares an agent or has no terminal. The tiers run from a hobby project (T0) to a regulated one (T3) on the same skeleton.

<table>
  <tr>
    <td width="50%" valign="top">
      <b>📋 Work waits for a defined change</b><br>
      From T1, every change to a governed file needs a change record that covers it: what, why and which files. <code>./franken work</code> is refused until the change is defined well enough for its tier.
    </td>
    <td width="50%" valign="top">
      <b>🧪 Evidence the engine runs</b><br>
      <code>./franken evidence run</code> runs the command and keeps its output and exit code. From T2 evidence must be executed, and from T1 it is bound to a hash of the files in scope, so editing one puts it out of date.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🔍 Nobody reviews their own work</b><br>
      Whoever recorded work on a change cannot review it. A rejection needs at least one finding, and it stands until the same reviewer records a later approve or reject in the same lens.
    </td>
    <td valign="top">
      <b>✍️ Signing is a person's job</b><br>
      Approvals are signed by a person at a terminal, and <code>./franken sign</code> refuses a process that declares an agent actor. At T3 two different people sign with SSH keys.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🔗 Append-only, hash-chained records</b><br>
      Change records and the human record only grow. <code>./franken verify</code> checks every chain, and <code>./franken check --base</code> compares them with the base branch, so a rewritten entry fails.
    </td>
    <td valign="top">
      <b>🗣️ What people said, word for word</b><br>
      Statements go into the human record verbatim. One that someone else wrote down stays unattested until a registered signer attests it. Requirements cite statements, so the work can be checked again against what was actually said.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🎚️ From porch lights to GxP</b><br>
      Four tiers set what each change must show, from T0 for the lights at home to T3 for a GxP computerized system. <code>./franken classify</code> works out the tier a project needs.
    </td>
    <td valign="top">
      <b>📚 Nine SOPs and a clause library</b><br>
      Procedures for change control, signatures, deviations, risk and more, and 108 clauses from 12 standards and regulations (21 CFR Part 11, EU GMP Annex 11, GAMP 5, ISO 9001, the EU AI Act and others). Each clause carries its verification status, and none has been checked by a human yet.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🤖 An org chart for your agents</b><br>
      18 agents in five departments, written as JSON in <code>org/</code> and compiled into Claude Code agents. <code>./franken check</code> fails when the two drift apart.
    </td>
    <td valign="top">
      <b>🔁 Workflows you can run again</b><br>
      Seven workflows, from a change request to its signature, building a new agent and re-checking the repo against what people said. JSON in, Claude Code workflow scripts out, and <code>./franken workflows dry-run</code> runs one against stub agents.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🖥️ The whole state on one page</b><br>
      The control room is one HTML file that opens offline: what waits for you, each change's gates, the trace from what a person said to the evidence, who signed what, and where the effort goes.
    </td>
    <td valign="top">
      <b>📖 A wiki in the same folder</b><br>
      Wiki pages live in <code>wiki/</code>, kept with the claude-obsidian plugin (the vault root is the repo root). <code>./franken wiki export --apply</code> brings its QMS views (change register, trace matrix, signature log) up to date through that plugin.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>🛡️ A guard inside Claude Code</b><br>
      In Claude Code sessions started in this folder, a hook reads each edit and each shell command before it runs and stops the common ways around the rules. It is a backstop: the gate is <code>./franken check</code> in CI and the human signature.
    </td>
    <td valign="top">
      <b>🚦 A CI gate on the base branch's rules</b><br>
      On every pull request the <code>qms</code> check runs the base branch's engine with the base branch's rules, so a pull request is judged by the rules it would merge into. It has not run on GitHub yet, and <a href="#what-does-not-protect-it">some gaps</a> remain.
    </td>
  </tr>
</table>

Nothing to install beyond Node 20 or later and git. The engine has no dependencies, and the records are text files in your repo.

## Meet Patch

<img src="assets/patch.svg" width="180" align="right" alt="Patch: a round creature sewn from four colored patches, waving with one hand and holding a clipboard with three checked boxes and an empty signature line.">

Patch is sewn together from four patches, the way this repo sews a QMS, a wiki, an org of agents and workflows around your code.

Patch does the work and holds up the clipboard. The signature line at the bottom is empty, because signing is a person's job. That line is yours.

<br clear="right">

## How a change moves

At T2, the tier of this template and of a typical client product, a change goes like this. Each step is an entry in the change record, written by the engine.

```mermaid
flowchart LR
    open["📝 Open"] --> define["📐 Define"] --> work["🛠️ Work"] --> evidence["🧪 Evidence"] --> review{{"🔍 Review"}}
    review -- reject --> work
    review -- approve --> sign(["✍️ Sign"])
    sign --> close["✅ Close"]
    classDef human fill:#FFE4DE,stroke:#E8735F,color:#1F2340
    classDef engine fill:#DDF6EE,stroke:#2E9E7E,color:#1F2340
    classDef step fill:#ECE8FF,stroke:#7C6CE0,color:#1F2340
    class sign human
    class evidence engine
    class open,define,work,review,close step
```

1. **Open**: what, why, and which files the change may touch.
2. **Define**: requirements with acceptance criteria, each traced to what a person said or to a clause, then the risk and a plan.
3. **Work**: usually an agent. The engine refuses it until the change is defined well enough for its tier.
4. **Evidence**: the engine runs the command and keeps its output and exit code.
5. **Review**: by someone who did not do the work. A rejection names what is wrong and sends the change back to work.
6. **Sign**: a person, at a terminal.
7. **Close**.

At T0 a change needs only a reason, the work and one check, and at T3 it needs more: [the four tiers](#the-four-tiers) has the summary.

### A change, start to finish

A change, start to finish, at tier T2. Run it in a throwaway project, not in this template, whose records hold its own build:

```bash
./franken init ../try-franken --name try-franken --type client-product --owner-from-git
cd ../try-franken                # a new project at T2, with empty records
export FRANKEN_MODEL=claude-sonnet-5-5
export FRANKEN_ACTOR=agent:chief-of-staff
./franken human new --title "The owner's request" --kind message
./franken human add HR-0001 --text "Greet the visitor by name." --speaker "The owner" --origin typed-to-agent
export FRANKEN_ACTOR=agent:implementer
./franken open --title "Greet the visitor" --reason "The owner asked for it." --scope code/src/greeting.mjs --source HS-0001
./franken req add CR-0001 --text "The page greets the visitor by name." --acceptance "A test shows the greeting." --source HS-0001
./franken risk CR-0001 --item "hazard=The greeting is wrong; severity=2; probability=2; mitigation=A test checks it"
./franken plan CR-0001 --summary "Write it behind a test." --step "write" --step "test" --rollback "Revert the commit."
# ...edit code/src/greeting.mjs...
./franken work CR-0001 --summary "Wrote the greeting." --files code/src/greeting.mjs
./franken evidence run CR-0001 --covers R1 -- "npm run test:code"
FRANKEN_ACTOR=agent:skeptic ./franken review CR-0001 --verdict approve --reasoning "Read the file and re-ran the test."
# The human step: sign refuses a process that declares an agent actor, so drop it first
unset FRANKEN_ACTOR FRANKEN_MODEL
./franken sign CR-0001           # a human, at a terminal, types their full name
./franken close CR-0001
```

At T3 every risk also needs `detectability=<1-5>` (FMEA, SOP-005). The lines before `unset` stand in for agents; in real use they run in a Claude Code session, and the human signs in their own terminal, where `FRANKEN_ACTOR` is not set.

At any point `./franken status CR-0001` shows which gates are done, what is missing, and the next command.

## The control room

The control room is one HTML file that opens offline. It shows what waits for you, each change's gates, the trace from what a human said to the evidence that proves it, who signed what, which agents get rejected, and where the effort goes over time. The page has a workflow builder (a plus button inserts a step) and a form that drafts a new agent. In the file, saving one downloads its JSON. `./franken ui --open` serves the same page on 127.0.0.1 and saves into the repo instead. It saves a governed file only under the edit guard's rule: where the guard warns or blocks, only when an open change that is ready for work covers it.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="assets/screenshots/change.png"><img src="assets/screenshots/change.png" alt="One change in the control room: its gates in a grid, a rejection by the skeptic agent with its finding, and the next command to run."></a>
      <br><b>One change.</b> Its gates, the finding that rejected it, and the next step.
    </td>
    <td width="50%" valign="top">
      <a href="assets/screenshots/trace.png"><img src="assets/screenshots/trace.png" alt="The Trace view: each requirement linked back to the statement a person made and forward to the evidence that proves it."></a>
      <br><b>Trace.</b> From what a person said, to a requirement, to its evidence.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <a href="assets/screenshots/audit.png"><img src="assets/screenshots/audit.png" alt="The Audit view: a signature log listing who signed what, when, by which method, and how long it waited."></a>
      <br><b>Audit.</b> Who signed what, how long it waited, which agents get rejected.
    </td>
    <td valign="top">
      <a href="assets/screenshots/allocation.png"><img src="assets/screenshots/allocation.png" alt="The Allocation view: a stacked chart of agent tokens per department per week, and each department's share against the range the project stage expects."></a>
      <br><b>Allocation.</b> Where the agents' effort goes, against what the stage expects.
    </td>
  </tr>
</table>

<details>
<summary><b>More screenshots:</b> the org, the workflow builder and the list of changes</summary>

<br>

<p><img src="assets/screenshots/org.png" alt="The Org view: departments as columns, each agent with its model, version, first-pass rate and rejections."></p>
<p><b>Org.</b> Who does the work, who they report to, and how often their work passes review.</p>

<p><img src="assets/screenshots/workflows.png" alt="The Workflows view: a list of workflows on the left and the steps of the selected workflow in an editor, with a plus button between steps."></p>
<p><b>Workflows.</b> The steps of each workflow, editable in place.</p>

<p><img src="assets/screenshots/changes.png" alt="The Changes view: every change with its status, a row of gate markers, who holds it and how long it has been open."></p>
<p><b>Changes.</b> Every change, its gates at a glance, and who holds it now.</p>

</details>

## The four tiers

| Tier | For | What a change must show |
|---|---|---|
| T0 Sandbox | Running the lights at home | A reason, the work, one check. No approval |
| T1 Standard | A personal site and its posts | Requirements with acceptance criteria, evidence for each, one human approval |
| T2 Controlled | A client product, an AI system | T1, plus trace to a human statement or a clause, risk and plan before work, executed evidence, an independent review |
| T3 Regulated | A GxP computerized system | T2, plus attested sources, signed requirements, an FMEA-style risk assessment, and two different people signing with SSH keys |

This table is a summary of `qms/taxonomy.json`. The tiers, the project types and the classification questions are defined once, in `qms/taxonomy.json`, and the engine reads its gates from that file. If the two disagree, the file is right. `./franken classify` works out the tier a project needs.

## Make a new project

```bash
./franken init ../porch-lights --name porch-lights --type home-automation
./franken init ../batch-review --name batch-review --type gxp-system --owner-from-git --ssh-key ~/.ssh/id_ed25519.pub
```

`--owner-from-git` registers you as the owner who signs, so it needs an interactive terminal and refuses a process that declares an agent actor. At T3 approvals are signed with an SSH key, so the owner needs `--ssh-key` there. The new project gets the engine, the procedures, the references, the org, the workflows, the hooks and the GitHub rules, with clean records and its own `qms/project.json`. Its README says what to do next.

> [!IMPORTANT]
> **Every signer the tier needs goes into the baseline commit.** On a pull request, `./franken check --base` counts only signatures by signers already in `qms/signers.json` on the base branch, so a pull request cannot add the people who approve it. The first signers therefore have to be in the first commit: register them before `--commit` (`--owner-from-git`, with `--ssh-key` at T3; a second person with `./franken signer add`), and `init --commit` refuses to commit a baseline whose signers cannot meet the tier's approval. If a project was committed without them, the way out is one commit outside the gate: the repository admin registers the missing signers at their own terminal (`./franken signer add`), commits `qms/signers.json` directly on the default branch, once, and pushes it past the ruleset (by switching the ruleset off for that push, or applying it only afterwards). That commit is the one step no change record covers; say so in the commit message. Every later edit to the signers goes through a change and a pull request (SOP-003).

To put the GitHub rules in place, replace `@OWNER_HANDLE` in `.github/CODEOWNERS` (or pass `--github <handle>` to `init`), push, and apply the ruleset with `tools/github/apply-ruleset.sh --apply`.

## What is enforced, and what is not

Read this before you rely on frankenrepo. It sorts each rule by what enforces it, and lists what has not been proven yet.

### Enforced by the engine and its checks

- The order of work for each tier, and every refusal says what is missing.
- From T1, evidence, reviews and signatures are bound to a hash of the files in scope. Change a file and they go out of date. At T0 nothing is bound (`manifest_binding` in `qms/taxonomy.json`), so a file edited after its check still closes.
- A reviewer cannot be an author. A rejection needs a finding. It belongs to its reviewer and its lens (a review with no lens is its own lens), and it stands until that reviewer records a later approve or reject in the same lens: new work, an edit, a comment, another reviewer's approval or the same reviewer's verdict in another lens does not clear it. Approvals are counted the same way, by the latest verdict per reviewer and lens. A standing rejection blocks approval at every tier, including tiers where no review is required.
- After a human rejection, only evidence and reviews recorded after the first work entry that follows the rejection count.
- Records are hash-chained and append-only. `./franken verify` finds an edited or reordered entry and one removed from the middle. Entries cut from the end of a record leave a shorter chain that still verifies: only `./franken check --base origin/main` catches them. It also proves nothing already recorded was rewritten, and that every changed governed file is covered by a change.
- Agent and workflow files in `.claude/` match their JSON definitions, and every `./franken` command written anywhere in the repo exists.
- A workflow gate step is an agent's report of what `./franken gate` printed. The workflow accepts it only when the agent ran the exact command and the exit code and `ok` agree, and counts a review only once the engine recorded it. The engine checks every rule again at each write and at `./franken sign`. At T3 a workflow stops at its requirements-approval step; sign it, then run the workflow again with the change id.

### Inside Claude Code: a backstop

Inside Claude Code sessions started in this folder, hooks add a backstop: the guard reads each edit and each shell command as text before it runs. It catches the common spellings of: a hand edit to a record, to a generated file or to `qms/signers.json` (denied to agents at every tier); an edit to a governed file without a change that is ready for work (blocked at T2 and T3, a warning at T1); a shell command that deletes, moves or overwrites a governed folder, where a glob or brace operand counts as the folder it expands in; a command that throws away uncommitted work across the tree, such as `git reset --hard`, `git stash` or `git checkout-index -f -a`, denied to agents where the edit guard warns or blocks; the signing commands, `signer add` or `signer key` run by an agent; an `--out` aimed at a protected path; and a write that does not name its actor. When it cannot judge a write (its config unreadable, input too large to read) it denies it. It cannot catch all: a write made by an interpreter or a script file (`node -e`, `python`, a script you run), or a command spelled in a way it does not read, gets through, as does any edit made outside Claude Code.

### The gate

The gate that cannot be talked around is `./franken check` in CI (the `qms` check, run from the base branch) and the human signature, within the limits listed below. On every pull request the `qms` check (in `.github/workflows/qms.yml`) runs `./franken verify` and `./franken check --base <base commit> --require approved`: every record verifies, nothing already recorded was rewritten, and every changed governed file is covered by an approved change. With `--base`, the check takes its rules from the base branch: the tier, gates, governed paths, demo flag and signers come from `qms/project.json`, `qms/taxonomy.json` and `qms/signers.json` as they are there, so a pull request cannot lower its own tier, un-govern a path or be approved by a signer it adds. A change to one of those files is judged by the base's rules and takes effect once it is merged. At T0 an uncovered or unapproved file is only a warning, so there the check passes a pull request with no change record at all, edits to the engine included (SOP-001). `./franken signer add` and `./franken signer key` are run by a person at their own terminal: they refuse a process with no terminal or one that declares an agent actor.

### What keeps a pull request from rewriting that gate

- **The gate comes from the base branch.** The workflow runs on `pull_request_target`, so GitHub takes `qms.yml` from the default branch, not from the pull request. It checks out the base commit's engine and runs it against the pull request's files with `FRANKEN_ROOT`. A pull request that edits `tools/franken/`, `./franken` or `qms.yml` is judged by the engine and the workflow as they are on the base, and those edits are governed files that need an approved change like any other.
- **The pull request's code never runs in the gate.** The job reads the pull request's files as data: no `npm install`, no script from the pull request, no extra check from its `tools/franken/checks/` (the engine loads those only from its own folder), a read-only token kept out of git's config, no secrets, no cache. The file says why, step by step. The tests, which do run the pull request's code, are a separate `tests` workflow on `pull_request` with no secrets. When a pull request changes the engine, the base engine still runs its data checks against it (`references`: the reference library's verification marks; `guardrails`) and skips, with a warning, the checks that compare a tree with its own engine (`docs-commands`, `agents-sync`, `workflows-sync`); the `tests` workflow runs those with the branch's own engine.
- **One exception, said loudly.** If the base branch has no engine at all, the gate falls back to the pull request's own engine, only for a pull request from this repository (never a fork), with a warning on the run that the gate proves nothing until the engine is on the base branch.
- **The required check is pinned to GitHub Actions.** The ruleset requires `qms` and `tests` from the GitHub Actions app (`integration_id` 15368, the id `GET /apps/github-actions` returns), so a status posted through the API or by another app does not count.
- **Code owners review the gate.** The ruleset requires a code owner's approval for a pull request that touches `/.github/`, `/tools/`, `/franken`, `/package.json` or the policy files in `qms/` (`.github/CODEOWNERS`, read from the base branch).

### What does not protect it

- **A sibling workflow.** A pull request can add a workflow on `pull_request` with a job named `qms` or `tests`. It reports from the GitHub Actions app too, and GitHub's documentation does not say whether a passing job of the same name hides the real gate's failure. Code owner review of `/.github/` is what stops this, so it only works with a real handle in `CODEOWNERS` and the ruleset applied as shipped. A project with one person cannot meet code owner review (GitHub does not count an author's approval of their own pull request); `apply-ruleset.sh --no-code-owner-review` turns it off and leaves this hole open.
- **The admin.** A repository admin can switch the ruleset off, edit it, or push past it. Nobody is on its bypass list, but the admin can add themselves. The ruleset protects the branch from everyone else, not from its admin.
- **What GitHub has not shown yet.** None of this has run on GitHub. The engine side was run locally: the base engine against a pull request tree in another folder, with an engine edit and a planted check on the branch (`tools/franken/test/fix-ci-policy.test.mjs`). That the `qms` check from `pull_request_target` reports on the pull request and satisfies the ruleset, and that `actions/checkout` accepts the two base-repository checkouts, needs one real pull request.

### Not proven yet

Not proven, and said so in `qms/procedures/SOP-003-signatures-and-approvals.md`:

- A typed signature is an attestation, not a proof. A process with write access could append one, and the terminal check can be met by a pseudo-terminal. SSH signatures (required at T3) are the independent check. A review on GitHub is another: the shipped `.github/rulesets/main.json` requires a code owner's approval for pull requests that touch the gate, and no approving review for other paths unless you apply it with `--approvals` (`tools/github/apply-ruleset.sh --approvals 1 --apply`; the script's header says what it sets).
- A record rewritten from its first entry with every hash recomputed passes `verify`. Only the comparison with the base branch, or an SSH signature, catches it.
- The reference library was checked against public pages by an agent. No clause has been checked by a human against the licensed text: `./franken refs list --unverified`.
- The compiled workflow scripts were run against stub agents in tests, not in the Claude Code workflow runtime. The hooks were tested on simulated input, not in a live session. The `qms` gate and the GitHub ruleset have not run on GitHub (see the gate above).

## Layout

```text
frankenrepo/            start Claude Code here
├── qms/                the QMS: procedures, taxonomy, controls, references, and the records
│   ├── procedures/     nine SOPs (change control, signatures, deviations, agents, ...)
│   ├── change-control/ change records and their evidence (written by the engine)
│   └── human-record/   what humans said, word for word (written by the engine)
├── wiki/               the LLM wiki's pages (the claude-obsidian vault root is the repo root)
├── org/                departments and agents, as JSON
├── workflows/          workflow definitions, as JSON
├── code/               the product code
├── tools/franken/      the engine: rules, CLI, checks, hooks, control room, tests
├── assets/             Patch, the badges and the screenshots in this README
├── .claude/            hooks and permissions, plus agents and workflows compiled from the JSON
└── .github/            pull request rules, CI, owners
```

`CLAUDE.md` has the rules for working here and a table of which file owns what. `qms/README.md` maps the QMS.

## Contributing

Issues and pull requests are welcome. This repo runs on its own rules, so a pull request that changes a governed file needs a change record that covers it. [CONTRIBUTING.md](CONTRIBUTING.md) says how, and [SECURITY.md](SECURITY.md) says how to report a security problem privately.

## License and credits

frankenrepo is made by [Gabriel J. Pérez Irizarry](https://gabezen.com), who sets up Claude for small teams, and [Ignacio Falcón Dvorsky](https://idfalcon.tech/en), who does data consulting and analytics at idFALCON.

MIT, see [LICENSE](LICENSE). A copy also sits in `tools/franken/LICENSE`, so the notice travels with the engine into every project made with `./franken init`. Patch, the badges and the screenshots in `assets/` are under the same license.

The wiki layer is a vault in the format of the claude-obsidian plugin by AgriciDaniel (MIT), created with that plugin's own commands.

<br>

<p align="center">
  <img src="assets/patch.svg" width="72" alt="">
  <br>
  <sub><b>Agents do the work. Humans sign for it.</b></sub>
</p>
