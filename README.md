# durable-task

跨重启的长任务执行器：经孤儿化启动器 spawn-detached.mjs 把命令交给脱离 web 进程树的子进程执行，append-only JSONL 账本记录生命周期（最后一条即当前状态），web 重启后仍可查询与收结果。解决「长活绑在 web 进程上，重启即丢」的缺口——官方 jobs 是进程内注册表，进程终止即消失。
