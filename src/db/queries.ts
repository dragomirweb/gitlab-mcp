/**
 * Database query helpers for GitLab MCP
 */

import type { Database } from 'bun:sqlite'
import type {
  AuthorPattern,
  ReviewCategory,
  ReviewItem,
  ReviewItemType,
  ReviewSession,
  ReviewStatus,
  Setting,
} from './schema'

export interface CreateSessionInput {
  mr_iid: number
  project_id: string
  source_branch: string
  author_username?: string
  head_sha?: string
  previous_head_sha?: string
}

export interface CreateReviewItemInput {
  session_id: number
  gitlab_note_id?: number
  discussion_id?: string
  type: ReviewItemType
  category?: ReviewCategory
  file_path?: string
  line_number?: number
  content: string
}

export class ReviewQueries {
  constructor(private db: Database) {}

  // Settings
  getSetting(key: string): Setting | null {
    return this.db
      .query<Setting, [string]>('SELECT * FROM settings WHERE key = ?')
      .get(key)
  }

  setSetting(key: string, value: string): void {
    this.db.run(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      [key, value],
    )
  }

  // Review Sessions
  createSession(input: CreateSessionInput): ReviewSession {
    const result = this.db.run(
      `INSERT INTO review_sessions (mr_iid, project_id, source_branch, author_username, head_sha, previous_head_sha)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        input.mr_iid,
        input.project_id,
        input.source_branch,
        input.author_username ?? null,
        input.head_sha ?? null,
        input.previous_head_sha ?? null,
      ],
    )
    return this.getSessionById(Number(result.lastInsertRowid))!
  }

  getSessionById(id: number): ReviewSession | null {
    return this.db
      .query<ReviewSession, [number]>(
        'SELECT * FROM review_sessions WHERE id = ?',
      )
      .get(id)
  }

  getActiveSessionByMR(
    project_id: string,
    mr_iid: number,
  ): ReviewSession | null {
    return this.db
      .query<ReviewSession, [string, number]>(
        `SELECT * FROM review_sessions 
       WHERE project_id = ? AND mr_iid = ? AND status IN ('in_progress', 'pending_changes')
       ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get(project_id, mr_iid)
  }

  getLatestSessionByMR(
    project_id: string,
    mr_iid: number,
  ): ReviewSession | null {
    return this.db
      .query<ReviewSession, [string, number]>(
        `SELECT * FROM review_sessions
       WHERE project_id = ? AND mr_iid = ?
       ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get(project_id, mr_iid)
  }

  getActiveSessionByBranch(
    project_id: string,
    source_branch: string,
  ): ReviewSession | null {
    return this.db
      .query<ReviewSession, [string, string]>(
        `SELECT * FROM review_sessions 
       WHERE project_id = ? AND source_branch = ? AND status IN ('in_progress', 'pending_changes')
       ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get(project_id, source_branch)
  }

  getLatestSessionByBranch(
    project_id: string,
    source_branch: string,
  ): ReviewSession | null {
    return this.db
      .query<ReviewSession, [string, string]>(
        `SELECT * FROM review_sessions
       WHERE project_id = ? AND source_branch = ?
       ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get(project_id, source_branch)
  }

  updateSessionStatus(id: number, status: ReviewStatus): void {
    this.db.run(
      `UPDATE review_sessions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [status, id],
    )
  }

  /** Backfill the MR author on a session created before it was known. */
  setSessionAuthor(id: number, author_username: string): void {
    this.db.run(
      `UPDATE review_sessions SET author_username = ? WHERE id = ? AND author_username IS NULL`,
      [author_username, id],
    )
  }

  /**
   * Update the HEAD SHA tracked by a session.
   * Moves the current head_sha to previous_head_sha before setting the new one.
   */
  updateSessionHeadSha(id: number, newHeadSha: string): void {
    this.db.run(
      `UPDATE review_sessions
       SET previous_head_sha = head_sha,
           head_sha = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [newHeadSha, id],
    )
  }

  // Review Items
  createReviewItem(input: CreateReviewItemInput): ReviewItem {
    const result = this.db.run(
      `INSERT INTO review_items (session_id, gitlab_note_id, discussion_id, type, category, file_path, line_number, content)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.session_id,
        input.gitlab_note_id ?? null,
        input.discussion_id ?? null,
        input.type,
        input.category ?? null,
        input.file_path ?? null,
        input.line_number ?? null,
        input.content,
      ],
    )
    return this.getReviewItemById(Number(result.lastInsertRowid))!
  }

  getReviewItemById(id: number): ReviewItem | null {
    return this.db
      .query<ReviewItem, [number]>('SELECT * FROM review_items WHERE id = ?')
      .get(id)
  }

  getReviewItemsBySession(session_id: number): ReviewItem[] {
    return this.db
      .query<ReviewItem, [number]>(
        'SELECT * FROM review_items WHERE session_id = ? ORDER BY created_at ASC',
      )
      .all(session_id)
  }

  getUnresolvedItemsBySession(session_id: number): ReviewItem[] {
    return this.db
      .query<ReviewItem, [number]>(
        'SELECT * FROM review_items WHERE session_id = ? AND resolved = 0 ORDER BY created_at ASC',
      )
      .all(session_id)
  }

  markItemResolved(id: number): void {
    this.db.run(
      `UPDATE review_items SET resolved = 1, resolved_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [id],
    )
  }

  /**
   * Recurring review findings for one MR author, across every past review.
   *
   * Only categories seen at least `minOccurrences` times are returned — a
   * single nit is noise, a repeated one is a habit. The session currently
   * being reviewed is excluded so an in-flight review never cites itself.
   */
  getAuthorPatterns(
    author_username: string,
    { minOccurrences = 2, excludeSessionId = 0 } = {},
  ): AuthorPattern[] {
    const rows = this.db
      .query<
        {
          category: ReviewCategory
          occurrences: number
          unresolved: number
          merge_requests: number
          last_seen: string
          examples: string
        },
        [string, number, number]
      >(
        `SELECT i.category                                       AS category,
                COUNT(*)                                         AS occurrences,
                SUM(CASE WHEN i.resolved = 0 THEN 1 ELSE 0 END)  AS unresolved,
                COUNT(DISTINCT s.project_id || '!' || s.mr_iid)  AS merge_requests,
                MAX(i.created_at)                                AS last_seen,
                GROUP_CONCAT(SUBSTR(i.content, 1, 160), CHAR(31)) AS examples
         FROM review_items i
         JOIN review_sessions s ON s.id = i.session_id
         WHERE s.author_username = ?
           AND i.category IS NOT NULL
           AND s.id != ?
         GROUP BY i.category
         HAVING occurrences >= ?
         ORDER BY occurrences DESC, last_seen DESC`,
      )
      .all(author_username, excludeSessionId, minOccurrences)

    return rows.map((row) => ({
      ...row,
      examples: (row.examples ?? '').split('\x1f').slice(0, 3),
    }))
  }

  /**
   * Drop the tracked review item for a deleted GitLab note.
   *
   * Without this, a retracted comment keeps inflating the author's category
   * counts and keeps showing up in get_review_status as an open finding.
   * Returns the number of rows removed.
   */
  deleteReviewItemByNoteId(gitlab_note_id: number): number {
    return this.db.run('DELETE FROM review_items WHERE gitlab_note_id = ?', [
      gitlab_note_id,
    ]).changes
  }

  updateItemGitLabIds(
    id: number,
    gitlab_note_id: number,
    discussion_id: string,
  ): void {
    this.db.run(
      `UPDATE review_items SET gitlab_note_id = ?, discussion_id = ? WHERE id = ?`,
      [gitlab_note_id, discussion_id, id],
    )
  }
}
