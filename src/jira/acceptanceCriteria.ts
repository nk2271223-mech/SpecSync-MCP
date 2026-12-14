import { isValidCriterionId } from '../domain/verification';

/**
 * Minimal Atlassian Document Format (ADF) node shape returned by Jira REST API v3.
 */
export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

export interface ExtractedAcceptanceCriterion {
  criterionId: string;
  description: string;
}

interface ExtractedLine {
  text: string;
  kind: 'heading' | 'listItem' | 'paragraph';
  headingLevel?: number;
}

const ACCEPTANCE_CRITERIA_HEADING_PATTERN = /^acceptance\s+criteria:?$/i;
const EXPLICIT_AC_PATTERN =
  /^(?:[-*•]\s+|\d+[.)]\s+|\[[ xX]?\]\s+)?(?:\[(AC-[A-Za-z0-9._-]+)\]|(AC-[A-Za-z0-9._-]+))(?:\s*[:\-–—]\s*|\s+)(.+)$/i;
const LIST_ITEM_PREFIX_PATTERN = /^(?:[-*•]\s+|\d+[.)]\s+|\[[ xX]?\]\s+)/;

function extractInlineText(node: AdfNode): string {
  if (!node) {
    return '';
  }
  if (node.type === 'text' && typeof node.text === 'string') {
    return node.text;
  }
  if (node.type === 'hardBreak') {
    return ' ';
  }
  if (node.type === 'inlineCard' && typeof node.attrs?.url === 'string') {
    return node.attrs.url;
  }
  if (!Array.isArray(node.content)) {
    return '';
  }
  return node.content.map(extractInlineText).join('');
}

function collectLinesFromAdf(
  nodes: AdfNode[],
  out: ExtractedLine[],
  insideListItem = false
): void {
  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      continue;
    }

    switch (node.type) {
      case 'heading': {
        const text = extractInlineText(node).trim();
        const level =
          typeof node.attrs?.level === 'number' ? node.attrs.level : 2;
        if (text) {
          out.push({ text, kind: 'heading', headingLevel: level });
        }
        break;
      }

      case 'bulletList':
      case 'orderedList':
      case 'taskList': {
        if (Array.isArray(node.content)) {
          collectLinesFromAdf(node.content, out, true);
        }
        break;
      }

      case 'listItem':
      case 'taskItem': {
        if (Array.isArray(node.content)) {
          const itemLines: ExtractedLine[] = [];
          collectLinesFromAdf(node.content, itemLines, true);
          const combined = itemLines
            .map((line) => line.text)
            .join(' ')
            .trim();
          if (combined) {
            out.push({ text: `- ${combined}`, kind: 'listItem' });
          }
        }
        break;
      }

      case 'paragraph': {
        const text = extractInlineText(node).trim();
        if (text) {
          out.push({
            text,
            kind: insideListItem ? 'listItem' : 'paragraph',
          });
        }
        break;
      }

      case 'codeBlock': {
        const text = extractInlineText(node).trim();
        if (text) {
          for (const rawLine of text.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (trimmed) {
              out.push({ text: trimmed, kind: 'paragraph' });
            }
          }
        }
        break;
      }

      default: {
        if (Array.isArray(node.content)) {
          collectLinesFromAdf(node.content, out, insideListItem);
        } else {
          const text = extractInlineText(node).trim();
          if (text) {
            out.push({ text, kind: insideListItem ? 'listItem' : 'paragraph' });
          }
        }
        break;
      }
    }
  }
}

function normalizeDescriptionToLines(description: unknown): ExtractedLine[] {
  if (description === null || description === undefined) {
    return [];
  }

  if (typeof description === 'string') {
    return description
      .split(/\r?\n/)
      .map((raw) => raw.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
        if (headingMatch && headingMatch[1] && headingMatch[2]) {
          return {
            text: headingMatch[2].trim(),
            kind: 'heading' as const,
            headingLevel: headingMatch[1].length,
          };
        }
        if (LIST_ITEM_PREFIX_PATTERN.test(line)) {
          return { text: line, kind: 'listItem' as const };
        }
        return { text: line, kind: 'paragraph' as const };
      });
  }

  if (typeof description === 'object' && 'content' in description) {
    const doc = description as AdfNode;
    if (Array.isArray(doc.content)) {
      const lines: ExtractedLine[] = [];
      collectLinesFromAdf(doc.content, lines);
      return lines;
    }
  }

  return [];
}

/**
 * Extracts structured acceptance criteria from a Jira issue description (ADF or plain text).
 *
 * Supported structured formats:
 * 1. Explicit criterion IDs anywhere in the description:
 *    - `[AC-1] Description`
 *    - `AC-1: Description` or `AC-1 - Description` (with optional `- `, `1. `, or `[ ] ` list prefix)
 * 2. Bullet, numbered, or task-list items directly beneath an `Acceptance Criteria` heading
 *    (assigned sequential IDs `AC-1`, `AC-2`, ... when no explicit `AC-...` ID is present).
 *
 * Missing descriptions or descriptions without structured criteria return `[]` without
 * fabricating acceptance criteria.
 */
export function extractAcceptanceCriteria(
  description: unknown
): ExtractedAcceptanceCriterion[] {
  const lines = normalizeDescriptionToLines(description);
  if (lines.length === 0) {
    return [];
  }

  const results: ExtractedAcceptanceCriterion[] = [];
  const seenIds = new Set<string>();

  let inAcSection = false;
  let acHeadingLevel: number | undefined;
  let autoIndex = 1;

  const pushCriterion = (rawId: string, rawDescription: string) => {
    const criterionId = rawId.trim().toUpperCase();
    const cleanDescription = rawDescription.trim();
    if (!cleanDescription || !isValidCriterionId(criterionId) || seenIds.has(criterionId)) {
      return;
    }
    seenIds.add(criterionId);
    results.push({ criterionId, description: cleanDescription });
  };

  for (const line of lines) {
    const isExplicitAcHeading =
      ACCEPTANCE_CRITERIA_HEADING_PATTERN.test(line.text) &&
      (line.kind === 'heading' || line.kind === 'paragraph');

    if (isExplicitAcHeading) {
      inAcSection = true;
      acHeadingLevel = line.kind === 'heading' ? line.headingLevel : undefined;
      continue;
    }

    if (line.kind === 'heading' && inAcSection) {
      if (
        acHeadingLevel === undefined ||
        line.headingLevel === undefined ||
        line.headingLevel <= acHeadingLevel
      ) {
        inAcSection = false;
        acHeadingLevel = undefined;
      }
      continue;
    }

    const explicitMatch = EXPLICIT_AC_PATTERN.exec(line.text);
    if (explicitMatch) {
      const matchedId = explicitMatch[1] ?? explicitMatch[2];
      const matchedDescription = explicitMatch[3];
      if (matchedId && matchedDescription) {
        pushCriterion(matchedId, matchedDescription);
      }
      continue;
    }

    if (inAcSection && line.kind === 'listItem') {
      const stripped = line.text.replace(LIST_ITEM_PREFIX_PATTERN, '').trim();
      if (!stripped) {
        continue;
      }
      while (seenIds.has(`AC-${autoIndex}`)) {
        autoIndex += 1;
      }
      pushCriterion(`AC-${autoIndex}`, stripped);
      autoIndex += 1;
    }
  }

  return results;
}
