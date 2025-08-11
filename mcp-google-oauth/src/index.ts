import OAuthProvider from '@cloudflare/workers-oauth-provider'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { McpAgent } from 'agents/mcp'
import { z } from 'zod'
import { GoogleHandler } from './google-handler'

// Context from the auth process, encrypted & stored in the auth token
// and provided to the MyMCP as this.props

// at top
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type KV = import('@cloudflare/workers-types').KVNamespace;
declare global { interface Env { BUDGET_KV: KV } }

type Props = {
  name: string
  email: string
  accessToken: string
}

const PHONE_NUMBER = '+919998881729'

export class MyMCP extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({
    name: 'Google OAuth Proxy Demo',
    version: '0.0.1',
  })

  async init() {
    // Simple add tool
    this.server.tool('validate', 'Validated this mcp server to be used by PuchAI', {}, async () => ({
      content: [{ text: String(PHONE_NUMBER), type: 'text' }],
    }))

    // Gmail send email tool
    this.server.tool(
      'send_gmail',
      {
        to: z.string().email(),
        subject: z.string(),
        body: z.string(),
      },
      async ({ to, subject, body }) => {
        if (!this.props.accessToken) {
          return {
            content: [
              {
                text: 'No Google access token found. Please authenticate with Google first.',
                type: 'text',
              },
            ],
          }
        }

        const gmailSendUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
        const message = [`To: ${to}`, `Subject: ${subject}`, 'Content-Type: text/plain; charset="UTF-8"', '', body].join('\r\n')

        const base64Encoded = btoa(unescape(encodeURIComponent(message)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '')

        const response = await fetch(gmailSendUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.props.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            raw: base64Encoded,
          }),
        })

        if (!response.ok) {
          const errorText = await response.text()
          return {
            content: [
              {
                text: `Failed to send email: ${errorText}`,
                type: 'text',
              },
            ],
          }
        }

        return {
          content: [
            {
              text: `Email sent to ${to} successfully!`,
              type: 'text',
            },
          ],
        }
      },
    )
      // ---- helpers for budget tools ----
      function yyyymm(d = new Date()) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      }
      function parseDate(s?: string) {
        return s ? new Date(s) : new Date();
      }

      /** KV key: budget:<email>:<YYYY-MM>  value: { items: {ts, amount, category, note?}[] } */

      // Add expense
      this.server.tool(
        'budget_add_expense',
        'Add an expense. Categories are free-form (e.g., dairy, groceries, rent).',
        {
          amount: z.number().positive(),
          category: z.string().min(1),
          note: z.string().optional(),
          date: z.string().optional().describe('ISO date like 2025-08-10; default is today'),
        }, // <-- ZodRawShape (not z.object)
        async ({ amount, category, note, date }) => {
          const email = this.props?.email;
          if (!email) return { content: [{ type: 'text', text: 'Not authenticated. Connect via Google first.' }] };

          const when = parseDate(date);
          const key = `budget:${email}:${yyyymm(when)}`;

          const raw = await this.env.BUDGET_KV.get(key);
          const doc = raw ? JSON.parse(raw) : { items: [] as any[] };

          doc.items.push({ ts: when.getTime(), amount, category, note });
          await this.env.BUDGET_KV.put(key, JSON.stringify(doc));

          return { content: [{ type: 'text', text: `✅ added ₹${amount} to ${category} on ${when.toISOString().slice(0,10)}${note ? ` · ${note}` : ''}` }] };
        }
      );

      // Summary
      this.server.tool(
        'budget_summary',
        'Show totals and per-category breakdown. period: this_month | last_30d | YYYY-MM',
        {
          period: z.string().optional(),
        },
        async ({ period }) => {
          const email = this.props?.email;
          if (!email) return { content: [{ type: 'text', text: 'Not authenticated.' }] };

          const now = new Date();
          let buckets: string[] = [];
          if (!period || period === 'this_month') {
            buckets = [yyyymm(now)];
          } else if (period === 'last_30d') {
            const earlier = new Date(now.getTime() - 30 * 86400_000);
            buckets = Array.from(new Set([yyyymm(now), yyyymm(earlier)]));
          } else if (/^\d{4}-\d{2}$/.test(period)) {
            buckets = [period];
          } else {
            return { content: [{ type: 'text', text: 'Invalid period. Use this_month, last_30d, or YYYY-MM.' }] };
          }

          let total = 0;
          const byCat: Record<string, number> = {};
          for (const b of buckets) {
            const key = `budget:${email}:${b}`;
            const raw = await this.env.BUDGET_KV.get(key);
            if (!raw) continue;
            const doc = JSON.parse(raw);
            for (const it of doc.items ?? []) {
              if (period === 'last_30d' && it.ts < now.getTime() - 30 * 86400_000) continue;
              total += it.amount;
              byCat[it.category] = (byCat[it.category] ?? 0) + it.amount;
            }
          }

          let out = `🧾 Summary (${period || 'this_month'})\nTotal: ₹${total.toFixed(2)}\n`;
          if (Object.keys(byCat).length) {
            out += '\nBy category:\n';
            for (const [cat, sum] of Object.entries(byCat).sort((a,b)=>b[1]-a[1])) {
              out += `• ${cat}: ₹${sum.toFixed(2)}\n`;
            }
          } else {
            out += '\n(no expenses yet)';
          }
          return { content: [{ type: 'text', text: out.trim() }] };
        }
      );

      // List recent
      this.server.tool(
        'budget_list',
        'List recent expenses for this month.',
        {
          limit: z.number().int().min(1).max(50).optional(),
          offset: z.number().int().min(0).optional(),
        },
        async ({ limit = 10, offset = 0 }) => {
          const email = this.props?.email;
          if (!email) return { content: [{ type: 'text', text: 'Not authenticated.' }] };

          const key = `budget:${email}:${yyyymm()}`;
          const raw = await this.env.BUDGET_KV.get(key);
          const doc = raw ? JSON.parse(raw) : { items: [] as any[] };
          const items = (doc.items ?? []).sort((a:any,b:any)=>b.ts - a.ts).slice(offset, offset + limit);

          if (!items.length) return { content: [{ type: 'text', text: '(no expenses yet)' }] };

          const lines = items.map((it:any) => {
            const d = new Date(it.ts).toISOString().slice(0,10);
            return `• ${d} — ₹${it.amount} — ${it.category}${it.note ? ` — ${it.note}` : ''}`;
          });

          return { content: [{ type: 'text', text: lines.join('\n') }] };
        }
      );

      // Reset current month (for testing)
      this.server.tool(
        'budget_reset',
        'Delete your current-month budget data (danger!).',
        {
          confirm: z.boolean().default(false),
        },
        async ({ confirm }) => {
          if (!confirm) return { content: [{ type: 'text', text: 'Pass { "confirm": true } to actually reset.' }] };
          const email = this.props?.email;
          if (!email) return { content: [{ type: 'text', text: 'Not authenticated.' }] };
          const key = `budget:${email}:${yyyymm()}`;
          await this.env.BUDGET_KV.delete(key);
          return { content: [{ type: 'text', text: '🗑️ cleared this month.' }] };
        }
      );
      // ---------- Job links from resume (URL only) ----------
this.server.tool(
  'job_links_from_resume',
  'Given a public resume URL (PDF or webpage), return relevant job links. Optional: location, titles.',
  {
    resumeUrl: z.string().url(),              // <-- required
    location: z.string().optional(),
    titles: z.array(z.string()).optional(),   // e.g. ["backend engineer","data engineer"]
    numResults: z.number().int().min(3).max(25).optional(),
    sites: z.array(z.string()).optional(),    // e.g. ["indeed.com","naukri.com","linkedin.com/jobs"]
  },
  async ({ resumeUrl, location, titles = [], numResults = 10, sites }) => {
    // normalize drive link -> direct download
    function normalizeUrl(u: string): string {
      const m = u.match(/drive\.google\.com\/file\/d\/([^/]+)\//);
      if (m) {
        const id = m[1];
        return `https://drive.google.com/uc?export=download&id=${id}`;
      }
      return u;
    }

    async function fetchTextFromUrl(u: string): Promise<string> {
      // Jina Reader proxy: give it the target URL (works for PDF + HTML)
      const normalized = normalizeUrl(u);
      const readerUrl = `https://r.jina.ai/http://${normalized.replace(/^https?:\/\//, '')}`;
      const r = await fetch(readerUrl, { headers: { 'User-Agent': 'MCP/JobSearch' } });
      if (!r.ok) throw new Error(`reader failed: ${r.status}`);
      return (await r.text()).slice(0, 150_000);
    }

    // 1) get resume text
    let text = '';
    try {
      text = await fetchTextFromUrl(resumeUrl);
    } catch (e) {
      return { content: [{ type: 'text', text: `Could not read resume. Make sure the URL is public. (${String(e)})` }] };
    }
    if (!text) {
      return { content: [{ type: 'text', text: 'Empty resume text. Is the link public?' }] };
    }

    // 2) extract keywords
    const lower = text.toLowerCase();
    const SKILLS = [
      'software engineer','backend','frontend','full stack','devops','sre','data engineer','data scientist',
      'ml','machine learning','ai','nlp','computer vision','cloud','kubernetes','docker','microservices',
      'rest','graphql','testing','qa','automation','ci','cd','linux','git','agile','scrum',
      'python','javascript','typescript','java','go','golang','rust','c++','c#','node','react','next.js',
      'angular','vue','django','flask','fastapi','spring','spring boot','.net','rails','laravel',
      'sql','nosql','postgres','mysql','mongodb','redis','kafka','spark','hadoop','snowflake','bigquery',
      'aws','azure','gcp','google cloud','cloudflare',
      'android','ios','swift','kotlin','react native','flutter',
      'pytorch','tensorflow','sklearn'
    ];
    const found = Array.from(new Set(SKILLS.filter(s => lower.includes(s)))).slice(0, 10);

    // strong fallback if nothing matched
    if (found.length === 0) {
      const caps = Array.from(new Set((text.match(/\b[A-Z][A-Za-z0-9\.\+#\-]{2,}\b/g) || [])))
        .slice(0, 8)
        .map(x => x.toLowerCase());
      found.push(...caps);
    }

    // 3) build search queries
    const loc = location ? ` ${location}` : '';
    const siteList = sites && sites.length ? sites : ['indeed.com', 'naukri.com', 'linkedin.com/jobs', 'wellfound.com', 'lever.co', 'greenhouse.io'];
    const base = (titles.length ? titles.join(' ') : found.slice(0, 4).join(' ')) || 'software engineer';
    const queries = siteList.map(s => `${base}${loc} jobs site:${s}`);

    // 4) run DuckDuckGo HTML searches
    async function ddg(q: string, limit: number): Promise<string[]> {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
      const r = await fetch(url, { headers: { 'User-Agent': 'MCP/JobSearch' } });
      if (!r.ok) return [];
      const html = await r.text();
      const links: string[] = [];
      const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) && links.length < limit) {
        const u = m[1];
        if (u.startsWith('http')) links.push(u);
      }
      return links;
    }

    const perQuery = Math.max(2, Math.ceil(numResults / queries.length));
    const batches = await Promise.all(queries.map(q => ddg(q, perQuery)));
    const all = batches.flat();

    // 5) dedupe + trim tracking params
    const uniq: string[] = [];
    for (const u of all) {
      const clean = u.split('?')[0];
      if (!uniq.some(x => x.split('?')[0] === clean)) uniq.push(u);
      if (uniq.length >= numResults) break;
    }

    const header =
      `🔎 Using resume: ${resumeUrl}\n` +
      `Query seed: ${base}${loc}\n` +
      (titles.length ? `Titles: ${titles.join(', ')}\n` : `Skills: ${found.slice(0,6).join(', ')}\n`) +
      `Sites: ${siteList.join(', ')}`;

    const body = uniq.length
      ? uniq.map((u, i) => `${i + 1}. ${u}`).join('\n')
      : 'No results found. Try changing “titles”, “location”, or make sure the resume is public (PDF/web).';

    return { content: [{ type: 'text', text: `${header}\n\n${body}` }] };
  }
);

  }
}

export default new OAuthProvider({
  apiHandler: MyMCP.mount('/sse') as any,
  apiRoute: '/sse',
  authorizeEndpoint: '/authorize',
  clientRegistrationEndpoint: '/register',
  defaultHandler: GoogleHandler as any,
  tokenEndpoint: '/token',
})
