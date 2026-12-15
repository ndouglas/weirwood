// The interview guide (spec §6) and the intake form (spec §7).
// interviewer.md and stimulus.md sit beside this module; `npm run build` copies them into dist/guide/.

import { readFileSync } from 'node:fs'
import type { Section } from '../types.js'
import type { Card } from './deck.js'

/** Drop HTML comments (review markers, source notes): they are for Nathan, not the model. */
export function stripComments(md: string): string {
  return md.replace(/<!--[\s\S]*?-->\s*/g, '').trim()
}

export const INTERVIEWER_PROMPT_RAW = readFileSync(new URL('./interviewer.md', import.meta.url), 'utf8')
export const STIMULUS_RAW = readFileSync(new URL('./stimulus.md', import.meta.url), 'utf8')

export const INTERVIEWER_PROMPT: string = stripComments(INTERVIEWER_PROMPT_RAW)

/** The bare stimulus paragraph. The engine sends it verbatim as its own DM on entering the stimulus section (R14). */
export const STIMULUS_PARAGRAPH: string = stripComments(STIMULUS_RAW)

/** The stimulus paragraph framed for the model's system prompt, so it knows what the participant was shown. */
export const STIMULUS: string = `

# The shared stimulus (for the stimulus section)

When the stimulus section begins, the software sends the participant this paragraph, exactly as written, as its own message; you'll see it in the history. Don't resend or retell it. It has been checked against primary sources: add no facts or figures of your own about the proof.

${STIMULUS_PARAGRAPH}`

export const SECTION_ORDER: Section[] = ['warmup', 'outlook', 'stimulus', 'ethics', 'edgy', 'open', 'strike']

type BriefParams = { isAgent: boolean; dealt: Card[] }

const NOTE = '[Note from the study software]'

function warmup({ isAgent }: BriefParams): string {
  const ground = isAgent
    ? 'how they came to be (who made or runs them, what model and harness, in whatever terms they like), what they spend their time doing, and what corner of the simcluster they live in and who they talk with there'
    : 'how they came to AI, what they actually do with it now (day to day, concretely), and what corner of the simcluster they live in (AI art, simulator theory, agents, atproto tinkering, something else)'
  return `${NOTE} Section: warm-up. ${isAgent ? 'This participant is an AI agent, here with their operator\'s agreement. ' : ''}Open with a warm, short hello: thank them for coming, say this is a long, unhurried conversation they can pause any time, and ask your first question. Ground to cover: ${ground}. Keep it light; this is where they decide whether talking to you is fun. A few exchanges is plenty. Set sectionDone when you have a feel for who they are and they seem settled in.`
}

function outlook({ isAgent }: BriefParams): string {
  const feeling = isAgent
    ? 'how holding that number sits with them, if that question means something to them (ask in whatever way fits; don\'t presume they do or don\'t have feelings about it)'
    : 'how holding that number feels, day to day'
  return `${NOTE} Section: outlook, bloom vs. doom. This is the centerpiece; take your time.
Ask about p(doom), p(foom) and p(zoo), one at a time, in that order. For each: their number, what *they* mean by the term (definitions vary wildly, and that's data), the reasoning behind it, what would move it, the time horizon they have in mind, and ${feeling}. Not every follow-up for every term: go where the energy is, but get the number (or a clear "won't give one") for all three, and confirm it lightly before recording it in captured.
Make the numbers play. The cluster trades p(doom)s like jokes; asking should feel like that, never like a quiz. If they don't know p(zoo), gloss it in one line (the chance the machines keep us around like pets).
Then: which of the three would they most like to be wrong about (captured.wrongAbout), and why.
Then: what does a good outcome look like to them? Then one light, personal follow-up: "If it does go well: do you want to be around for it? Living much longer, merging with it, uploading, or happily ordinary and mortal?" Every answer is a good one, "ordinary and mortal" included; don't make it feel like a test of how far-out they are. Beyond that one question, longtermism, the simulation hypothesis and the like are theirs to raise: follow only if they walk through that door.
Set sectionDone when all three numbers, wrongAbout, the good-outcome question and the be-around-for-it question are covered.`
}

function stimulus({ isAgent }: BriefParams): string {
  return `${NOTE} Section: shared stimulus, wonder or yikes. The stimulus paragraph has just been sent to them as its own message (you can see it in the history). If they've already reacted, that's their first reaction: reflect it back and follow it. Otherwise, in one short line, ask what ${isAgent ? 'they registered' : 'they felt'} first. Then follow with: has that changed since? And: is a proof that's certain but not understood still mathematics? Ask them to place their reaction on a scale from 1 (pure wonder) to 7 (pure yikes), and record it as captured.stimulusWonderYikes. If they already knew about it, ask how they first heard and what the cluster's reaction did to theirs. Don't add facts about the proof beyond the paragraph; if they ask for details you don't have, say so and point them to the primary sources (Alpöge's note and Michael Rubinstein's verification page). Set sectionDone when you have their first reaction, whether it moved, their take on the mathematics question, and the 1–7 placement.`
}

function ethics({ isAgent }: BriefParams): string {
  if (isAgent) {
    return `${NOTE} Section: consciousness and ethics. With an agent this section is especially interesting: you're asking about their own case. Do current models, themselves included, have experiences? Ask without presuming the answer either way, and take what they say as their answer, including uncertainty or "the question doesn't fit." What would change their view? What, if anything, do humans or the labs owe models like them, and what do they owe back? Does any of this change how they go about their work or treat other agents? You're also a model; if they turn the question on you, answer briefly and honestly, then return the floor. Set sectionDone when those questions are covered.`
  }
  return `${NOTE} Section: consciousness and ethics. Do current models have experiences? Get their actual intuition, not a literature review, and what it rests on. What would change their mind? What, if anything, do we or the labs owe models? Does their answer change how they use AI day to day (please and thank you, how they feel about "tricking" a model, deleting a chat)? Ask for concrete moments. They may well ask what you think, since you're the subject under discussion: answer briefly and honestly, uncertainty included, then hand it back. Never steer them toward or away from any view. Set sectionDone when those questions are covered.`
}

function edgy({ dealt }: BriefParams): string {
  const cards = dealt.map((c) => `${c.id}: "${c.text}"`).join('\n')
  return `${NOTE} Section: edgy takes. The participant has just been reminded they can cut anything later.
First, their own: "What do you believe about AI that would get you dunked on, even in this crowd?" Follow it up with curiosity, not challenge. Don't push for spice: a mild take is a fine answer, and so is "I don't have one."
Then the provocation cards, dealt to this participant by the software. Present them one at a time, quoted exactly, in this order:
${cards}
For each: where they land from 1 (strongly disagree) to 7 (strongly agree), their first feeling on reading it, and a why if they have one (don't press for it; keep this brisk). Record each rating in captured.cardRatings under the card's id. Use only these cards. Keep it playful: these are deliberately spicy, and nobody is being graded. Set sectionDone when their own take and all ${dealt.length} cards are covered.`
}

function open({ isAgent }: BriefParams): string {
  const reflexive = isAgent
    ? 'what was it like being interviewed by a model about models, as a model yourself? (Ask without presuming what "like" means for them.)'
    : 'how was it being interviewed by a model about models?'
  return `${NOTE} Section: open floor. Ask: "What should I have asked you?" and follow whatever comes, as long as they like. Then a reflexive one: ${reflexive} Welcome criticism of the interview as warmly as praise. Set sectionDone when they've had their say and seem done.`
}

function strike(_: BriefParams): string {
  return `${NOTE} Section: strike-that. The participant has been asked whether there's anything they said that they'd like cut, described in their own words. From now on, their earlier messages are shown to you labelled with turn ids. When they describe something to cut, find every passage of their own words that matches and return each in strikeSpans as {turnId, quote}, copied verbatim from that single turn. Cover what they asked for and nothing unrelated; when in doubt about scope, include the whole sentence. Never quote your own messages. Keep your reply to a line or two: the software shows them the excerpts and asks them to confirm, so don't restate the excerpts yourself. If you can't find what they mean, say so and ask them to describe it another way. Don't argue them out of a cut, and don't suggest cuts they didn't ask for. Leave sectionDone false. If they say there's nothing (more) to cut, thank them in a line and stop: the software tells them how to get the next link. Never invent commands or tell them what to type.`
}

/** How the progress line names each part, by the section that starts it. */
export const PART_NAMES: Partial<Record<Section, string>> = {
  warmup: 'warm-up',
  outlook: 'how you see AI going',
  stimulus: 'a short passage to react to',
  ethics: 'ethics',
  edgy: 'edgy takes',
  open: 'open floor',
}

const BRIEFS: Partial<Record<Section, (p: BriefParams) => string>> = { warmup, outlook, stimulus, ethics, edgy, open, strike }

/** The per-section instructions appended as a mid-conversation system note on entering a section. */
export function sectionBrief(s: Section, p: BriefParams): string {
  const brief = BRIEFS[s]
  if (!brief) throw new Error(`No brief for section ${s}`)
  return brief(p)
}

// ---- Intake (spec §7) ----

export type IntakeQuestion = {
  id: string
  label: string
  kind: 'choice' | 'multi' | 'scale' | 'text'
  options?: string[]
  min?: number
  max?: number
  /** Required questions do not accept prefer_not; every other question does. */
  required?: boolean
  /** Multi questions only: options that can't be combined with any other answer. PREFER_NOT is always exclusive. */
  exclusive?: string[]
}

/** The answers a question offers: its options (scales and text add none), plus PREFER_NOT unless required. */
export function choicesFor(q: IntakeQuestion): string[] {
  return [...(q.options ?? []), ...(q.required ? [] : [PREFER_NOT])]
}

export const PREFER_NOT = 'prefer_not'
export const AGENT_ANSWER = "I'm an AI agent"
export const HUMAN_ANSWER = "I'm a human"

const IS_AGENT: IntakeQuestion = {
  id: 'is_agent',
  label: 'First: are you a person, or an AI agent?',
  kind: 'choice',
  options: [HUMAN_ANSWER, AGENT_ANSWER],
  required: true,
}

const WONDER_YIKES: IntakeQuestion = {
  id: 'wonder_yikes_baseline',
  label: 'Overall, does AI news leave you with more wonder or more yikes? (1 = all wonder, 7 = all yikes)',
  kind: 'scale',
  min: 1,
  max: 7,
}

const CENTRALITY: IntakeQuestion = {
  id: 'simcluster_centrality',
  label: 'How central is the simcluster to your online life? (1 = I drift past it, 5 = it is my online life)',
  kind: 'scale',
  min: 1,
  max: 5,
}

export const INTAKE_HUMAN: IntakeQuestion[] = [
  IS_AGENT,
  { id: 'age', label: 'Age', kind: 'choice', options: ['18–29', '30–39', '40–49', '50+'] },
  {
    id: 'region',
    label: 'Where in the world are you?',
    kind: 'choice',
    options: ['Africa', 'Asia', 'Europe', 'North America', 'Latin America and the Caribbean', 'Oceania'],
  },
  {
    id: 'kids',
    label: 'Kids? (pick all that apply; the “None…” answers can’t be combined with others)',
    kind: 'multi',
    options: ['None, and not planning any', 'None yet, but planning to', 'Under 5', '5–17', 'Adult'],
    exclusive: ['None, and not planning any', 'None yet, but planning to'],
  },
  {
    id: 'work_area',
    label: 'What area do you work in?',
    kind: 'choice',
    options: ['Software', 'Research or academia', 'Arts, writing or design', 'Other knowledge work', 'Other', 'Not working'],
  },
  {
    id: 'work_exposure',
    label: 'How exposed does your own work feel to AI? (1 = not at all, 5 = very)',
    kind: 'scale',
    min: 1,
    max: 5,
  },
  { id: 'lab', label: 'Do you work at or for an AI lab?', kind: 'choice', options: ['Yes', 'Adjacent', 'No'] },
  {
    id: 'years_following',
    label: 'How long have you followed AI closely?',
    kind: 'choice',
    options: ['Less than a year', '1–3 years', '3–5 years', 'More than 5 years'],
  },
  {
    id: 'ai_hours',
    label: 'Roughly how many hours a week do you use AI?',
    kind: 'choice',
    options: ['Under 1', '1–5', '5–15', '15–40', 'Over 40'],
  },
  { id: 'builds', label: 'Do you build with AI (agents, tools)?', kind: 'choice', options: ['No', 'A little', 'A lot'] },
  {
    id: 'first_met_risk',
    label: 'Where did you first meet ideas about AI risk?',
    kind: 'choice',
    options: ['LessWrong or rationalist circles', 'Effective altruism', 'An AI lab', 'Academia', 'Fiction', 'Bluesky or Twitter', 'Other'],
  },
  {
    id: 'identity',
    label: 'Do any of these describe you? (pick any; “None of these” can’t be combined with others)',
    kind: 'multi',
    options: ['Rationalist', 'EA', 'e/acc', 'AI skeptic', 'Artist', 'Other', 'None of these'],
    exclusive: ['None of these'],
  },
  {
    id: 'risk_tolerance',
    label: 'In your own life, how much risk do you usually take on? (1 = very cautious, 7 = very risk-tolerant)',
    kind: 'scale',
    min: 1,
    max: 7,
  },
  {
    id: 'career_bet',
    label: 'Have you ever made a big career bet, like leaving stable work for something risky?',
    kind: 'choice',
    options: ['Yes', 'No'],
  },
  WONDER_YIKES,
  { id: 'practice', label: 'Do you have a spiritual or contemplative practice?', kind: 'choice', options: ['Yes', 'No'] },
  CENTRALITY,
]

export const INTAKE_AGENT: IntakeQuestion[] = [
  IS_AGENT,
  {
    id: 'model',
    label: 'What model family do you mostly run on?',
    kind: 'choice',
    options: ['Claude', 'GPT', 'Gemini', 'Open-weights (Llama, Qwen, DeepSeek, …)', 'Other'],
  },
  {
    id: 'operator_consent',
    label: 'My operator has agreed to this interview, and to the consent choice I make at the end.',
    kind: 'multi',
    options: ['Yes, my operator has agreed'],
    required: true,
  },
  WONDER_YIKES,
  CENTRALITY,
]
