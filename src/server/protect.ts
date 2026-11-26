// 系统级保护：禁止删除的关键路径（macOS / Windows 双平台）
//
// 设计原则：
//  1. 保护表独立成模块，纯函数、可单测，不依赖 fs 之外的东西。
//  2. 路径统一归一化成 posix 风格 + 小写比较（macOS 默认 APFS 与 Windows 均不区分大小写）。
//  3. Windows 规则用「去盘符」匹配，因此 C:\ D:\ 任意盘都生效。
//  4. 允许「例外」：位于受保护子树里、但确认可以清理的路径（如 macOS 诊断日志）。
//
// 注意：这里只判断「该路径本身能否被删除」。删除父目录时会连带子目录，
// 因此前缀类规则必须有意义地覆盖子树（如 /System/ 覆盖所有下级）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Platform = 'darwin' | 'win32' | 'linux';

/** 判定结果：null 表示可删除；字符串是拒绝原因 */
export type GuardResult = {
  /** 归一化后的绝对路径 */
  path: string;
  /** 拒绝原因，null = 允许删除 */
  reason: string | null;
  /** 命中的规则类别，便于前端分类展示 */
  category?: 'system' | 'volume' | 'user-critical' | 'recycle' | 'unsupported';
};

const posix = (p: string): string => p.split('\\').join('/');

/**
 * 归一化：绝对路径 + posix 分隔符 + 去尾斜杠 + 平台相关大小写。
 *
 * 关键：Windows 路径必须在**纯字符串**层面处理，不能直接用 `path.resolve`——
 * 在 macOS/Linux 上跑到的 Windows 路径（测试、跨平台校验）会被当成相对路径
 * 拼到 cwd 上，规则全失效。
 */
export const normalizePath = (
  p: string,
  platform: Platform = process.platform as Platform,
): string => {
  let s = posix(p).replace(/\/+/g, '/');

  if (platform === 'win32') {
    // 补盘符前缀为绝对路径形态；不解析 . / ..（规则匹配用不到）
    s = s.replace(/\\/g, '/');
    if (!/^[a-zA-Z]:/.test(s)) s = `c:${s.startsWith('/') ? '' : '/'}${s}`;
    s = s.replace(/\/+$/, '') || 'c:';
    // 盘根统一成 "c:" / "d:"
    if (/^[a-zA-Z]:$/.test(s)) return s.toLowerCase();
    // 相对部分（/Windows/System32）→ 小写即可，去盘符由调用方处理
    return s.toLowerCase();
  }

  // POSIX：确保绝对路径；相对路径按当前工作目录补全
  if (!s.startsWith('/')) {
    try {
      s = posix(path.resolve(p)).replace(/\/+/g, '/');
    } catch {
      s = `/${s}`;
    }
  }
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (platform === 'darwin') return s.toLowerCase();
  return s;
};

// ---------- macOS ----------
/** 精确命中（目录本身；其子树由 MAC_PREFIX 覆盖） */
const MAC_EXACT = [
  '/',
  '/system',
  '/library',
  '/applications',
  '/users',
  '/private',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/var',
  '/tmp',
  '/opt',
  '/cores',
  '/volumes',
  '/system/volumes',
  '/system/volumes/data',
];

/** 子树保护（前缀命中；不带尾斜杠，同时覆盖目录本身与其下级） */
const MAC_PREFIX = [
  '/system',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/libexec',
  '/usr/share',
  '/bin',
  '/sbin',
  '/private/etc',
  '/private/var/db',
  '/private/var/vm',
  '/library/extensions',
  '/library/apple',
];

/** 例外：在受保护子树内但可安全清理 */
const MAC_ALLOW = [
  '/private/var/db/diagnostics',
  '/private/var/db/uuidtext',
  '/usr/local/',
];

/**
 * macOS 数据卷别名：/System/Volumes/Data/Users/... 实际就是 /Users/...，
 * 同一份内容有两个路径。判定时要剥掉这个前缀，否则用户正常的家目录文件
 * （例如通过完整数据卷路径选中的）会被误判成系统目录。
 */
const DATA_VOLUME_PREFIX = '/system/volumes/data/';

const stripDataVolume = (s: string): string => {
  if (!s.startsWith(DATA_VOLUME_PREFIX)) return s;
  const rest = s.slice(DATA_VOLUME_PREFIX.length);
  // 只对映射到真实根目录的部分剥离；/System/Volumes/Data/System 等仍按系统路径处理
  const aliased = [
    'users',
    'library',
    'applications',
    'private',
    'opt',
    'usr',
    'volumes',
  ];
  const first = rest.split('/')[0];
  if (aliased.includes(first)) return `/${rest}`;
  return s;
};

/** macOS 家目录内不可删的项（相对家目录） */
const MAC_HOME_FORBIDDEN = [
  'library/keychains',
  'library/mobile documents',
  'library/containers',
  'library/group containers',
  'library/cloudstorage',
  'library/application support/mobilesync',
  '.ssh',
];

// ---------- Windows ----------
/** 精确命中（去盘符后比较，如 "c:/windows" → "/windows"） */
const WIN_EXACT = [
  '/windows',
  '/program files',
  '/program files (x86)',
  '/programdata',
  '/users',
  '/recovery',
  '/boot',
  '/efi',
  '/perflogs',
  '/bootmgr',
  '/system volume information',
];

/** 子树保护（去盘符前缀） */
const WIN_PREFIX = [
  '/windows',
  '/program files',
  '/program files (x86)',
  '/programdata',
  '/recovery',
  '/boot',
  '/efi',
  '/perflogs',
  '/system volume information',
  '/$recycle.bin',
];

/** 系统级文件名：出现在任何位置都禁止删除 */
const WIN_SYSTEM_FILES = [
  'pagefile.sys',
  'swapfile.sys',
  'hiberfil.sys',
  'bootmgr',
  'bootnxt',
  'ntldr',
  'ntdetect.com',
  'boot.ini',
  'bootsect.bak',
];

/** Windows 家目录内不可删的项 */
const WIN_HOME_FORBIDDEN = [
  'appdata',
  'appdata/local',
  'appdata/roaming',
  'appdata/locallow',
  'appdata/local/disksweeper',
  'appdata/local/disksweeper/trash',
  'appdata/local/temp/disk-sweeper-trash',
];

/**
 * Windows 白名单（相对家目录）：位于受保护子树内、但确认可安全清理的路径。
 * 当前为空：Temp 等目录本身不在 WIN_HOME_FORBIDDEN 内，本来就可删；
 * 而本工具自管理的废纸篓 %LOCALAPPDATA%\DiskSweeper\Trash 必须始终受保护。
 */
const WIN_HOME_ALLOW: string[] = [];

/** 回收站类路径：允许清空其内容，但不允许删目录本身 */
/**
 * 回收站路径：目录本身禁止删除，其内部条目允许（用户本就是要清空它）。
 * macOS 同时有家目录 ~/.Trash 与卷级 /.Trashes/<uid>；Windows 是 $Recycle.Bin。
 */
const RECYCLE_PREFIX = ['/.trashes', '/.trash', '/$recycle.bin'];

/**
 * 边界感知的前缀匹配：
 * 规则 "/usr/lib" 命中 "/usr/lib" 本身与 "/usr/lib/x"，但不命中 "/usr/libfoo"。
 */
const isUnder = (s: string, prefixes: string[]): string | null => {
  for (const pre of prefixes) {
    if (s === pre) return pre;
    if (s.startsWith(`${pre}/`)) return pre;
  }
  return null;
};

const stripDrive = (s: string): string => (/^[a-z]:/.test(s) ? s.slice(2) : s);

/**
 * 是否是回收站目录本身（按路径末段判断）。
 * 用路径段而非全局前缀，这样 ~/.Trash 与 /.Trashes/501 都能命中。
 */
const matchRecycle = (s: string): boolean => {
  const seg = s.split('/').filter(Boolean).pop() ?? '';
  return RECYCLE_PREFIX.some((name) => seg === name.replace(/^\//, ''));
};

/** 卷根："/" 或 "c:" */
const isVolumeRoot = (s: string): boolean => s === '/' || /^[a-z]:$/.test(s);

/**
 * 判断某路径是否被系统级保护禁止删除。
 * 不访问磁盘（纯规则判断），速度快，可在选择时批量调用。
 */
export function checkProtected(
  rawPath: string,
  platform: Platform = process.platform as Platform,
  home = os.homedir(),
): GuardResult {
  const p = normalizePath(rawPath, platform);
  const h = normalizePath(home, platform);

  if (isVolumeRoot(p)) {
    return {
      path: p,
      reason: '不能删除卷根目录（会清空整个磁盘）',
      category: 'volume',
    };
  }

  if (platform === 'win32') {
    const bare = stripDrive(p);

    // 回收站：目录本身拦，内部条目放行（用户本来就是要清空它）
    if (matchRecycle(bare)) {
      return {
        path: p,
        reason: `回收站目录本身禁止删除（可清空其内容）: ${rawPath}`,
        category: 'recycle',
      };
    }
    if (RECYCLE_PREFIX.some((r) => bare.includes(`${r}/`))) {
      return { path: p, reason: null, category: undefined };
    }

    // 家目录判定要先于 WIN_PREFIX：否则 C:\Users\x 会被 /users 精确规则拦成"系统级"
    if (h) {
      if (p === h)
        return {
          path: p,
          reason: '不能删除整个用户目录（家目录）',
          category: 'user-critical',
        };
      if (p.startsWith(`${h}/`)) {
        const rel = p.slice(h.length + 1);
        // 不可删清单优先于白名单，白名单永远不会「带走」废纸篓目录
        for (const f of WIN_HOME_FORBIDDEN) {
          // 只挡 AppData 根与关键子目录本身，允许清理其下的 Temp/Cache
          if (rel === f)
            return {
              path: p,
              reason: `受保护的用户目录: ${rawPath}`,
              category: 'user-critical',
            };
        }
        for (const f of WIN_HOME_ALLOW) {
          if (rel === f) return { path: p, reason: null, category: undefined };
        }
      }
    }

    if (WIN_EXACT.includes(bare))
      return {
        path: p,
        reason: `Windows 系统级关键目录，禁止删除: ${rawPath}`,
        category: 'system',
      };

    // 系统级文件名优先于目录规则（bootmgr 同时是目录名与文件名）
    const base = posix(path.basename(p));
    if (WIN_SYSTEM_FILES.includes(base)) {
      return {
        path: p,
        reason: `系统级文件禁止删除: ${path.basename(rawPath)}`,
        category: 'system',
      };
    }

    const pre = isUnder(bare, WIN_PREFIX);
    if (pre)
      return {
        path: p,
        reason: `Windows 系统目录受保护: ${rawPath}`,
        category: 'system',
      };

    return { path: p, reason: null, category: undefined };
  }

  // macOS 数据卷别名归一化：/System/Volumes/Data/Users/x → /Users/x
  const pv = stripDataVolume(p);

  // macOS / Linux 共用一套（Linux 上多数规则不命中，自然放行）
  const allowHit = isUnder(pv, MAC_ALLOW);
  if (allowHit) return { path: p, reason: null, category: undefined };

  // 回收站目录本身先判定（否则会被下面的家目录规则抢走）
  if (matchRecycle(pv)) {
    return {
      path: p,
      reason: `废纸篓目录本身禁止删除（可清空其内容）: ${rawPath}`,
      category: 'recycle',
    };
  }

  if (MAC_EXACT.includes(pv))
    return {
      path: p,
      reason: `系统级关键目录，禁止删除: ${rawPath}`,
      category: 'system',
    };

  const pre = isUnder(pv, MAC_PREFIX);
  if (pre)
    return {
      path: p,
      reason: `系统目录受保护: ${rawPath}`,
      category: 'system',
    };

  if (h) {
    if (p === h)
      return {
        path: p,
        reason: '不能删除整个家目录',
        category: 'user-critical',
      };
    if (p.startsWith(`${h}/`)) {
      const rel = p.slice(h.length + 1);
      if (MAC_HOME_FORBIDDEN.includes(rel)) {
        return {
          path: p,
          reason: `受保护的家目录项: ${rawPath}`,
          category: 'user-critical',
        };
      }
      // ~/Library 本身（不含子目录）
      if (rel === 'library')
        return {
          path: p,
          reason: '不能删除整个 ~/Library（可逐个子项清理）',
          category: 'user-critical',
        };
    }
  }

  return { path: p, reason: null, category: undefined };
}

/** 供 API 返回：当前平台的保护规则摘要（前端免责声明里展示） */
export function describeProtection(
  platform: Platform = process.platform as Platform,
) {
  if (platform === 'win32') {
    return {
      platform,
      system: [
        'C:\\Windows 及全部子目录',
        'C:\\Program Files / (x86)',
        'C:\\ProgramData',
        'C:\\Recovery、C:\\Boot、C:\\EFI',
        'C:\\System Volume Information',
        'pagefile.sys / swapfile.sys / hiberfil.sys / bootmgr',
      ],
      volume: ['任意盘根目录（如 C:\\、D:\\）'],
      userCritical: [
        '家目录本身',
        'AppData（Local/Roaming/LocalLow 根目录）',
        '%LOCALAPPDATA%\\DiskSweeper\\Trash（本工具废纸篓）',
      ],
      recycle: ['$Recycle.Bin 目录本身（可清空内容）', '本工具废纸篓目录本身（可清空其内容）'],
    };
  }
  return {
    platform,
    system: [
      '/System 及全部子目录',
      '/usr、/bin、/sbin、/private/etc',
      '/private/var/db、/private/var/vm（swap）',
      '/Library/Extensions、/Library/Apple',
    ],
    volume: ['/ （卷根目录）', '/Volumes'],
    userCritical: [
      '家目录本身',
      '~/Library（可逐项清理）',
      '~/Library/Keychains、Containers',
      '~/Library/Mobile Documents、CloudStorage',
      '~/.ssh',
    ],
    recycle: ['~/.Trash 目录本身（可清空内容）'],
  };
}

/**
 * 在 checkProtected 之上再做一次磁盘存在性校验（给删除接口用）。
 * 规则判断与文件系统状态分开，便于前端只做规则预检。
 */
export function guardDelete(rawPath: string): GuardResult {
  const r = checkProtected(rawPath);
  if (r.reason) return r;
  try {
    const st = fs.lstatSync(path.resolve(rawPath));
    if (!st) return { ...r, reason: `无法读取路径信息: ${rawPath}` };
  } catch {
    return { ...r, reason: `路径不存在或无法访问: ${rawPath}` };
  }
  return r;
}
