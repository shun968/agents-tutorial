// 手元で画面を試すための、メモリ上の偽物の API(pnpm dev:mock)。本番の成果物には入らない。

import { MAX_FILES_PER_THREAD, MAX_RUNS_PER_THREAD } from '../limits';
import { ApiError, messageFor } from './errors';
import type { Api, FileItem, Member, Run, Thread, ThreadDetail } from './types';

const ME: Member = { sub: 'me-sub', email: 'me@example.com', name: '自分 太郎' };
const OTHERS: Member[] = [
  { sub: 'u-hanako', email: 'hanako@example.com', name: '山田 花子' },
  { sub: 'u-jiro', email: 'jiro@example.com', name: '鈴木 次郎' },
];
const DAILY_LIMIT = 10;
const THREAD_LIMIT = 20;

type Row = { thread: Omit<Thread, 'role'>; members: Member[]; files: FileItem[]; runs: Run[] };

const fail = (status: number, code: string): never => {
  throw new ApiError(status, code, messageFor(status, code));
};
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));

export function createMockApi(opts: { notInvited?: boolean; costStopped?: boolean; userCostStopped?: boolean; onNotInvited?: () => void } = {}): Api {
  const blobs = new Map<string, Blob>();
  let runsToday = 1;

  const rows: Row[] = [
    {
      thread: { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: '契約書の確認', ownerSub: ME.sub, ownerName: ME.name, createdAt: iso(86_400_000), lastRunAt: iso(3_600_000) },
      members: [OTHERS[0]!],
      files: [
        { id: 'f-1', name: 'contract.pdf', contentType: 'application/pdf', sizeBytes: 234_567, status: 'ready', uploadedBy: ME.sub, createdAt: iso(86_000_000) },
      ],
      runs: [
        {
          id: 'r-1', senderSub: ME.sub, senderName: ME.name, instruction: 'ページ数とメタデータを確認してください。', status: 'succeeded',
          result: 'ページ数: 12\nタイトル: 業務委託契約書\n暗号化: なし\n\n<b>これは HTML として解釈されず、文字のまま表示されます</b>',
          error: null, createdAt: iso(3_700_000), startedAt: iso(3_690_000), finishedAt: iso(3_600_000),
        },
      ],
    },
    {
      thread: { id: 'aaaaaaaa-0000-4000-8000-000000000002', title: '図面の PNG', ownerSub: OTHERS[1]!.sub, ownerName: OTHERS[1]!.name, createdAt: iso(172_800_000), lastRunAt: iso(90_000_000) },
      members: [ME],
      files: [],
      runs: [
        { id: 'r-2', senderSub: OTHERS[1]!.sub, senderName: OTHERS[1]!.name, instruction: '画像の大きさを教えてください。', status: 'failed', result: null, error: '実行が時間内に終わりませんでした。', createdAt: iso(90_000_000), startedAt: iso(89_990_000), finishedAt: iso(89_690_000) },
      ],
    },
  ];

  // 時間の経過で、実行の状態を進める(2 秒で実行中、7 秒で完了)
  function advance(run: Run): void {
    if (run.status !== 'queued' && run.status !== 'running') return;
    const age = Date.now() - Date.parse(run.createdAt);
    if (age >= 7000) {
      run.status = 'succeeded';
      run.result = `(偽物の結果)\n指示「${run.instruction}」を受け取りました。`;
      run.finishedAt = iso();
      run.startedAt ??= iso(5000);
    } else if (age >= 2000) {
      run.status = 'running';
      run.startedAt ??= iso();
    }
  }

  const roleOf = (row: Row): Thread['role'] | null =>
    row.thread.ownerSub === ME.sub ? 'owner' : row.members.some((m) => m.sub === ME.sub) ? 'member' : null;

  function find(id: string): { row: Row; role: Thread['role'] } {
    const row = rows.find((r) => r.thread.id === id);
    const role = row ? roleOf(row) : null;
    if (!row || !role) return fail(404, 'not_found');
    return { row, role };
  }

  const toThread = (row: Row, role: Thread['role']): Thread => ({ ...row.thread, role });

  async function guard(): Promise<void> {
    await wait();
    if (opts.notInvited) {
      opts.onNotInvited?.();
      fail(403, 'not_invited');
    }
  }

  return {
    async getMe() {
      await guard();
      return { ...ME, groups: ['members'], usage: { runsToday, dailyLimit: DAILY_LIMIT, threads: rows.filter((r) => r.thread.ownerSub === ME.sub).length, threadLimit: THREAD_LIMIT, monthlyCostStopped: opts.costStopped === true, userCostStopped: opts.userCostStopped === true } };
    },
    async listThreads() {
      await guard();
      return rows
        .flatMap((row) => {
          const role = roleOf(row);
          return role ? [toThread(row, role)] : [];
        })
        .sort((a, b) => (b.lastRunAt ?? b.createdAt).localeCompare(a.lastRunAt ?? a.createdAt));
    },
    async createThread(title) {
      await guard();
      if (rows.filter((r) => r.thread.ownerSub === ME.sub).length >= THREAD_LIMIT) fail(429, 'limit_threads');
      const row: Row = { thread: { id: crypto.randomUUID(), title, ownerSub: ME.sub, ownerName: ME.name, createdAt: iso(), lastRunAt: null }, members: [], files: [], runs: [] };
      rows.push(row);
      return toThread(row, 'owner');
    },
    async getThread(id): Promise<ThreadDetail> {
      await guard();
      const { row, role } = find(id);
      row.runs.forEach(advance);
      return structuredClone({ thread: toThread(row, role), members: row.members, files: row.files, runs: row.runs });
    },
    async deleteThread(id) {
      await guard();
      const { row, role } = find(id);
      if (role !== 'owner') fail(403, 'forbidden');
      rows.splice(rows.indexOf(row), 1);
    },
    async createFile(threadId, f) {
      await guard();
      const { row } = find(threadId);
      if (row.files.length >= MAX_FILES_PER_THREAD) fail(429, 'limit_files');
      const file: FileItem = { id: crypto.randomUUID(), ...f, status: 'pending', uploadedBy: ME.sub, createdAt: iso() };
      row.files.push(file);
      return { file: { ...file }, upload: { url: `mock://upload/${file.id}`, fields: { key: `threads/${threadId}/${file.id}`, 'Content-Type': f.contentType } } };
    },
    async uploadToStorage(upload, file) {
      await wait(400);
      blobs.set(upload.url.split('/').pop()!, file);
    },
    async completeFile(threadId, fileId) {
      await guard();
      const file = find(threadId).row.files.find((x) => x.id === fileId);
      if (!file || !blobs.has(fileId)) return fail(404, 'not_found');
      file.status = 'ready';
      return { ...file };
    },
    async getFileUrl(threadId, fileId) {
      await guard();
      const file = find(threadId).row.files.find((x) => x.id === fileId);
      if (!file) return fail(404, 'not_found');
      const blob = blobs.get(fileId) ?? new Blob(['(偽物のファイル)'], { type: 'text/plain' });
      return URL.createObjectURL(blob);
    },
    async createRun(threadId, instruction) {
      await guard();
      const { row } = find(threadId);
      if (opts.costStopped) fail(429, 'limit_monthly_cost');
      if (opts.userCostStopped) fail(429, 'limit_user_monthly_cost');
      if (runsToday >= DAILY_LIMIT) fail(429, 'limit_daily_runs');
      if (row.runs.length >= MAX_RUNS_PER_THREAD) fail(429, 'limit_thread_runs');
      const run: Run = { id: crypto.randomUUID(), senderSub: ME.sub, senderName: ME.name, instruction, status: 'queued', result: null, error: null, createdAt: iso(), startedAt: null, finishedAt: null };
      row.runs.push(run);
      row.thread.lastRunAt = run.createdAt;
      runsToday += 1;
      return { ...run };
    },
    async listUsers() {
      await guard();
      return [...OTHERS];
    },
    async addMember(threadId, sub) {
      await guard();
      const { row, role } = find(threadId);
      if (role !== 'owner') fail(403, 'forbidden');
      const user = OTHERS.find((u) => u.sub === sub);
      if (!user) return fail(400, 'invalid_member');
      if (!row.members.some((m) => m.sub === sub)) row.members.push(user);
      return [...row.members];
    },
    async removeMember(threadId, sub) {
      await guard();
      const { row, role } = find(threadId);
      if (role !== 'owner' && sub !== ME.sub) fail(403, 'forbidden');
      row.members = row.members.filter((m) => m.sub !== sub);
    },
  };
}
