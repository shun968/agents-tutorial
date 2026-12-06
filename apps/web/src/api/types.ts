// API の型。仕様書(HTTP API の節)から写したもの。

export type Thread = {
  id: string;
  title: string;
  ownerSub: string;
  ownerName: string;
  role: 'owner' | 'member';
  createdAt: string;
  lastRunAt: string | null;
};

export type Member = { sub: string; email: string; name: string };

export type FileContentType = 'application/pdf' | 'image/png';

export type FileItem = {
  id: string;
  name: string;
  contentType: FileContentType;
  sizeBytes: number;
  status: 'pending' | 'ready';
  uploadedBy: string;
  createdAt: string;
};

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export type Run = {
  id: string;
  senderSub: string;
  senderName: string;
  instruction: string;
  status: RunStatus;
  result: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type Me = {
  sub: string;
  email: string;
  name: string;
  groups: string[];
  usage: {
    runsToday: number;
    dailyLimit: number;
    threads: number;
    threadLimit: number;
    // 今月の費用の見積もりが上限に達し、新しい指示を止めている。古い API では付かないので、ないときは false として扱う
    monthlyCostStopped?: boolean;
    // この利用者が今月使える費用の上限に達し、この利用者の新しい指示を止めている。ないときは false として扱う
    userCostStopped?: boolean;
  };
};

export type ThreadDetail = { thread: Thread; members: Member[]; files: FileItem[]; runs: Run[] };

export type Upload = { url: string; fields: Record<string, string> };

export type NewFile = { name: string; contentType: FileContentType; sizeBytes: number };

// 画面が使う API の操作。本物(http.ts)と、手元で試すための偽物(mock.ts)がある
export interface Api {
  getMe(): Promise<Me>;
  listThreads(): Promise<Thread[]>;
  createThread(title: string): Promise<Thread>;
  getThread(id: string): Promise<ThreadDetail>;
  deleteThread(id: string): Promise<void>;
  createFile(threadId: string, file: NewFile): Promise<{ file: FileItem; upload: Upload }>;
  // 署名付き POST で、ファイルを S3 に直接送る
  uploadToStorage(upload: Upload, file: File): Promise<void>;
  completeFile(threadId: string, fileId: string): Promise<FileItem>;
  getFileUrl(threadId: string, fileId: string): Promise<string>;
  createRun(threadId: string, instruction: string): Promise<Run>;
  listUsers(): Promise<Member[]>;
  addMember(threadId: string, sub: string): Promise<Member[]>;
  removeMember(threadId: string, sub: string): Promise<void>;
}
