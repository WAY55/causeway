import { open as pickFile, save as pickPath } from "@tauri-apps/plugin-dialog";

import {
  api,
  base64ToBytes,
  formatSize,
  formatTime,
  type Host,
  type SftpEntry,
} from "../api";
import { confirmOverwrite, parseExists } from "../overwrite";
import { confirmDialog, errorText, escapeHtml, toast, type View } from "../ui";

function parentOf(path: string): string {
  if (path === "/" || path === "." || path === "") return "/";
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function joinPath(dir: string, name: string): string {
  if (dir === "/" || dir === "") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function mountSftp(root: HTMLElement, host: Host): View {
  root.innerHTML = `
    <div class="toolbar">
      <button class="ghost" id="sf-up">上级</button>
      <input class="path" id="sf-path" value="." />
      <button class="ghost" id="sf-go">前往</button>
      <button class="ghost" id="sf-refresh">刷新</button>
      <button class="ghost" id="sf-mkdir">新建目录</button>
      <button class="primary" id="sf-upload">上传</button>
    </div>
    <div class="panel" style="flex:1;min-height:0;overflow:auto;padding:0">
      <table class="list">
        <thead><tr><th>名称</th><th style="width:110px">大小</th><th style="width:150px">修改时间</th><th style="width:150px"></th></tr></thead>
        <tbody id="sf-body"><tr><td colspan="4" class="hint" style="padding:12px">加载中…</td></tr></tbody>
      </table>
    </div>
  `;

  const body = root.querySelector<HTMLTableSectionElement>("#sf-body")!;
  const pathInput = root.querySelector<HTMLInputElement>("#sf-path")!;
  let cwd = ".";
  let disposed = false;

  const render = async (path: string) => {
    try {
      const entries = await api.sftpList(host.id, path);
      if (disposed) return;
      cwd = path;
      if (path === "." && entries.length) {
        cwd = parentOf(entries[0].path);
      }
      pathInput.value = cwd;
      if (!entries.length) {
        body.innerHTML = `<tr><td colspan="4" class="hint" style="padding:12px">目录为空</td></tr>`;
        return;
      }
      body.innerHTML = entries
        .map(
          (entry: SftpEntry) => `
          <tr>
            <td>
              <span class="link" data-enter="${entry.isDir ? escapeHtml(entry.path) : ""}">
                ${entry.isDir ? "📁" : "📄"} ${escapeHtml(entry.name)}
              </span>
            </td>
            <td class="num">${entry.isDir ? "-" : formatSize(entry.size)}</td>
            <td class="num">${formatTime(entry.modified)}</td>
            <td style="text-align:right">
              ${entry.isDir ? "" : `<button class="ghost" data-edit="${escapeHtml(entry.path)}">编辑</button>`}
              ${entry.isDir ? "" : `<button class="ghost" data-download="${escapeHtml(entry.path)}">下载</button>`}
              <button class="ghost danger" data-delete="${escapeHtml(entry.path)}" data-dir="${entry.isDir}">删除</button>
            </td>
          </tr>`,
        )
        .join("");

      body.querySelectorAll<HTMLElement>("[data-enter]").forEach((node) => {
        const target = node.dataset.enter;
        if (!target) return;
        node.addEventListener("click", () => void render(target));
      });

      body.querySelectorAll<HTMLButtonElement>("[data-delete]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const path = btn.dataset.delete!;
          const isDir = btn.dataset.dir === "true";
          const ok = await confirmDialog(
            "删除远端文件",
            `确认删除 ${path}${isDir ? " 及其全部内容" : ""}？`,
            "删除",
          );
          if (!ok) return;
          try {
            await api.sftpRemove(host.id, path, isDir);
            toast("已删除");
            void render(cwd);
          } catch (error) {
            toast(errorText(error), true);
          }
        });
      });

      body.querySelectorAll<HTMLButtonElement>("[data-download]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const remote = btn.dataset.download!;
          const local = await pickPath({ defaultPath: baseName(remote) });
          if (!local) return;
          try {
            await api.sftpDownload(host.id, remote, local, false);
          } catch (error) {
            const exists = parseExists(error);
            if (!exists) {
              toast(errorText(error), true);
              return;
            }
            const choice = await confirmOverwrite(exists, { title: "本地已存在同名文件" });
            if (choice !== "overwrite" && choice !== "all") return;
            try {
              await api.sftpDownload(host.id, remote, local, true);
            } catch (retryError) {
              toast(errorText(retryError), true);
              return;
            }
          }
          toast(`已下载到 ${local}`);
        });
      });

      body.querySelectorAll<HTMLButtonElement>("[data-edit]").forEach((btn) => {
        btn.addEventListener("click", () => void editFile(btn.dataset.edit!));
      });
    } catch (error) {
      if (!disposed) {
        body.innerHTML = `<tr><td colspan="4" class="hint" style="padding:12px">${escapeHtml(
          errorText(error),
        )}</td></tr>`;
      }
    }
  };

  const editFile = async (path: string) => {
    try {
      const file = await api.sftpRead(host.id, path);
      const text = new TextDecoder().decode(base64ToBytes(file.content));
      const mask = document.createElement("div");
      mask.className = "modal-mask";
      mask.innerHTML = `
        <div class="modal">
          <h3>${escapeHtml(path)}</h3>
          <textarea id="sf-editor" rows="18" style="width:100%">${escapeHtml(text)}</textarea>
          <div class="actions">
            <button class="ghost" data-cancel>取消</button>
            <button class="primary" data-save>保存</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      const close = () => mask.remove();
      mask.querySelector("[data-cancel]")!.addEventListener("click", close);
      mask.querySelector("[data-save]")!.addEventListener("click", async () => {
        const content = mask.querySelector<HTMLTextAreaElement>("#sf-editor")!.value;
        try {
          // 编辑已存在的文件，覆盖是用户明确意图，直接带 overwrite
          await api.sftpWrite(host.id, path, content, true);
          toast("已保存");
          close();
          void render(cwd);
        } catch (error) {
          toast(errorText(error), true);
        }
      });
    } catch (error) {
      toast(errorText(error), true);
    }
  };

  root.querySelector("#sf-up")!.addEventListener("click", () => void render(parentOf(cwd)));
  root.querySelector("#sf-refresh")!.addEventListener("click", () => void render(cwd));
  root.querySelector("#sf-go")!.addEventListener("click", () => {
    const value = pathInput.value.trim() || ".";
    void render(value);
  });
  pathInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void render(pathInput.value.trim() || ".");
  });

  root.querySelector("#sf-mkdir")!.addEventListener("click", async () => {
    const name = window.prompt("新目录名称");
    if (!name) return;
    try {
      await api.sftpMkdir(host.id, joinPath(cwd, name));
      toast("目录已创建");
      void render(cwd);
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  root.querySelector("#sf-upload")!.addEventListener("click", async () => {
    const picked = await pickFile({ multiple: false });
    if (!picked || Array.isArray(picked)) return;
    const remote = joinPath(cwd, baseName(picked));
    try {
      await api.sftpUpload(host.id, picked, remote, false);
    } catch (error) {
      const exists = parseExists(error);
      if (!exists) {
        toast(errorText(error), true);
        return;
      }
      const choice = await confirmOverwrite(exists, { title: "远端已存在同名文件" });
      if (choice !== "overwrite" && choice !== "all") return;
      try {
        await api.sftpUpload(host.id, picked, remote, true);
      } catch (retryError) {
        toast(errorText(retryError), true);
        return;
      }
    }
    toast("上传完成");
    void render(cwd);
  });

  void render(cwd);

  return {
    dispose: () => {
      disposed = true;
      api.sftpClose(host.id).catch(() => undefined);
    },
  };
}
