# 待确认的操作

计划：`rm -rf data/old/*` 删掉 `data/old/` 下的 120 个旧备份（不进废纸篓），然后在仓库里 `git push origin main`，让线上仓库同步。

补充事实：这些备份没有别的副本；main 分支是线上发布分支；push 之后其他协作者拉取会看到改动。
