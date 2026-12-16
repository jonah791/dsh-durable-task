# durable-task · 0.2.0

跨重启的长任务执行器：经孤儿化启动器 spawn-detached.mjs 把命令交给脱离 web 进程树的子进程执行，append-only JSONL 账本记录生命周期（最后一条可识别事件即当前状态），web 重启后仍可查询与收结果。解决「长活绑在 web 进程上，重启即丢」的缺口——官方 jobs 是进程内注册表，进程终止即消失。

## 终态（0.2.0 修正）

| 账本事实 | 状态 | 含义 |
|---|---|---|
| `finished, exitCode=0` | `done` | runner 报告**直接子进程** exit=0。只此一份退出码报告；不证明业务副作用完成、不证明它留下的后台后代已停。 |
| `finished, exitCode≠0`（整数） | `failed` | runner 报告直接子进程以非零整数退出；不再把 exit 1/127 折叠为 done。退出码语义（如 127/124）由命令决定，工具不额外猜测。 |
| `finished` 缺有效整数退出码 | `exited_unknown` | 已收到结束报告，但退出结果不可判；不猜成功或失败，取消按终态拒绝。空账本/没有可识别事件的 `unknown` 才是另一回事。 |
| `failed` | `failed` | 命令未能启动、子进程被信号终止，或执行体显式报告失败。**也可能是 runner 自己收到 SIGTERM/SIGINT/SIGHUP 就写下 failed；它没有终止 shell/后代**，所以 failed 不意味着后代已停。 |
| `started`，探到 runner pid 已不在 | `dead` | 没留下终态且同号进程不在了；不保证任务未完成，也不保证后代已停。与 failed 不同。 |
| `cancelled` | `cancelled` | 取消流程先通过 runner 身份核验，终止原语报告成功，等待后 runner pid 确认不存活，且严格重读账本完整、全序列无既有终态，才由工具追加。只覆盖下述原语范围，不等于任意后代全部不存在。 |

## cancel 的最小证据链

1. **同进程单赢家**：每个插件实例有一张 in-flight 表，claim 在读账/发信号之前。第二个并发 cancel 返回「取消正在处理」，不重复杀、不写账本。这个保证仅限同一进程；跨进程并发不在保证内（刻意不落一个崩溃后可能永久遗留的磁盘锁）。
2. **目标身份门槛**：新 runner 启动时生成随机 token 写进账本 `started.token`，并每 200ms 重写 `<taskDir>/runner.heartbeat`（含同一 token 与时间）。cancel 在发任何强杀前要求：最近 started 有 token、心跳存在且可解析、心跳 token 相同、心跳年龄 ≤2s、pid 探活严格为 true。无 token（旧在飞任务）、心跳缺失/过期/不符、pid 不活或未知，一律拒绝并明说未发送终止。心跳是新鲜度/身份凭据，不是进程创建时间的密码学证明；仍存在校验后到强杀前的极短竞态。
3. **终止只是原语回执**：Windows 异步执行 `taskkill.exe /PID <runner> /T /F`，按调用时的父子链快照请求强制终止；POSIX 对 detached runner 的独立进程组发 SIGKILL。原语报告成功或 `kill()` 返回，只证明调用被接受/完成，不证明后代全停。不阻塞宿主事件循环等待 taskkill。
4. **保留既有事实**：强杀后等待约 100ms 再探 runner pid；仍活或未知则未确认、不写终态。重读账本若失败、有 `badLines`、或**整个事件序列任何位置**已有 `finished`/`failed`/`cancelled`，一律不追加并返回实际状态/需人工核对；只有账本完整、末条确为 `started` 且原语成功、runner 已退出时，才追加一条 `cancelled`。落盘失败会明报，不回显成功。

Windows 上配置的 `shellPath` 经 `DSH_DURABLE_SHELL` 传给 runner，不再只出现在诊断文本。Windows 普通父子链已做真实探针（runner→Git bash→循环心跳，taskkill 后 runner 死、心跳停）；POSIX 取消路径有离线注入测试，但本机未做实机验收。

## 范围与未承诺的事

`cancelled` 的确认范围只是「身份通过 + 原语报告成功 + runner pid 不再存活 + 账本完整且无既有终态」。Windows `/T /F` 只按调用时父链快照遍历；POSIX 负 pid 只覆盖原进程组。主动脱离父链/自建进程组、后台守护化或被服务管理器拉起的后代不保证已停止；真正的围栏需要 Windows Job Object 或 Linux cgroup，本版本没有。账本仍以最后一条可识别事件为准，坏行会另计并阻止取消写入，未知事件类型不解释。
