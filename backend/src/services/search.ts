// Full-text search over messages and files, limited to the conversations the person can read.
import { SEARCH_MAX_OFFSET } from '../../../shared/search-limits.ts';
import type { SearchResponse } from '../api.ts';
import { db } from '../db.ts';
import { badRequest } from '../http.ts';
import type { MessageRow } from '../types.ts';
import { MESSAGE_COLUMNS } from '../types.ts';
import { readableSql, requireRead, type Who } from './access.ts';
import { FILE_COLUMNS, fileDto, hydrateMessages, type FileMetaRow } from './dto.ts';
import { toTsQuery } from './text.ts';

export type SearchParams = {
  q: string;
  type: 'messages' | 'files';
  channelId?: number;
  /** The author of a message, or the uploader of a file. */
  userId?: number;
  from?: Date;
  to?: Date;
  sort: 'newest' | 'relevance';
  offset: number;
  limit: number;
};

// Matches are wrapped in the control characters U+0002 and U+0003, which stored text can never contain,
// so the client can highlight them without parsing HTML.
const HEADLINE = `'StartSel=' || chr(2) || ', StopSel=' || chr(3) || ', MaxWords=28, MinWords=10, MaxFragments=2, FragmentDelimiter=" ... "'`;

export async function search(user: Who, p: SearchParams): Promise<SearchResponse> {
  const tsq = toTsQuery(p.q);
  const filtered = p.channelId !== undefined || p.userId !== undefined || p.from !== undefined || p.to !== undefined;
  const result: SearchResponse = { query: p.q, type: p.type, messages: [], files: [], total: 0, offset: p.offset, hasMore: false };
  if (!tsq && !filtered) throw badRequest('Type something to search for.');
  if (!tsq && p.q.trim()) return result; // only punctuation: nothing can match
  if (p.channelId !== undefined) await requireRead(db, p.channelId, user);

  const params: unknown[] = [user.id];
  const arg = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const query = tsq ? `to_tsquery('english', ${arg(tsq)})` : null;
  const byScore = query !== null && p.sort === 'relevance';

  if (p.type === 'messages') {
    const where = [`m.deleted_at is null`, `m.kind <> 'system'`, readableSql('c', '$1')];
    if (query) where.push(`m.search @@ ${query}`);
    if (p.channelId !== undefined) where.push(`m.channel_id = ${arg(p.channelId)}`);
    if (p.userId !== undefined) where.push(`m.user_id = ${arg(p.userId)}`);
    if (p.from) where.push(`m.created_at >= ${arg(p.from)}`);
    if (p.to) where.push(`m.created_at < ${arg(p.to)}`);
    const snippet = query ? `ts_headline('english', page.body, ${query}, ${HEADLINE})` : `left(page.body, 240)`;
    // The snippet is built only for the rows of this page, because it is the expensive part.
    const rows = await db.many<MessageRow & { total: number; snippet: string }>(
      `select page.*, ${snippet} as snippet
         from (select ${MESSAGE_COLUMNS}, count(*) over() as total, ${query ? `ts_rank(m.search, ${query})` : '0'} as score
                 from messages m join channels c on c.id = m.channel_id
                where ${where.join(' and ')}
                order by ${byScore ? 'score desc, ' : ''}m.id desc
                limit ${arg(p.limit)} offset ${arg(p.offset)}) page
        order by ${byScore ? 'page.score desc, ' : ''}page.id desc`,
      params,
    );
    const messages = await hydrateMessages(db, rows, user);
    result.messages = messages.map((message, i) => ({ message, snippet: rows[i]?.snippet ?? '' }));
    result.total = rows[0]?.total ?? 0;
    const nextOffset = p.offset + rows.length;
    result.hasMore = nextOffset <= SEARCH_MAX_OFFSET && nextOffset < result.total;
    return result;
  }

  const where = [`f.message_id is not null`, readableSql('c', '$1')];
  if (query) where.push(`f.search @@ ${query}`);
  if (p.channelId !== undefined) where.push(`f.channel_id = ${arg(p.channelId)}`);
  if (p.userId !== undefined) where.push(`f.uploader_id = ${arg(p.userId)}`);
  if (p.from) where.push(`f.created_at >= ${arg(p.from)}`);
  if (p.to) where.push(`f.created_at < ${arg(p.to)}`);
  const snippet = query ? `case when page.content_head is null then '' else ts_headline('english', page.content_head, ${query}, ${HEADLINE}) end` : `''`;
  const rows = await db.many<FileMetaRow & { total: number; snippet: string }>(
    `select page.id, page.channel_id, page.message_id, page.uploader_id, page.name, page.ext, page.mime, page.kind, page.size,
            page.width, page.height, page.has_thumb, page.created_at, page.total, ${snippet} as snippet
       from (select ${FILE_COLUMNS}, left(f.content_text, 20000) as content_head, count(*) over() as total,
                    ${query ? `ts_rank(f.search, ${query})` : '0'} as score
               from files f join channels c on c.id = f.channel_id
              where ${where.join(' and ')}
              order by ${byScore ? 'score desc, ' : ''}f.id desc
              limit ${arg(p.limit)} offset ${arg(p.offset)}) page
      order by ${byScore ? 'page.score desc, ' : ''}page.id desc`,
    params,
  );
  result.files = rows.map((row) => ({ file: fileDto(row), snippet: row.snippet }));
  result.total = rows[0]?.total ?? 0;
  const nextOffset = p.offset + rows.length;
  result.hasMore = nextOffset <= SEARCH_MAX_OFFSET && nextOffset < result.total;
  return result;
}
