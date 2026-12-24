import fs from "node:fs/promises";
import path from "node:path";

export class HistoryStore {
  constructor(filePath, limit = 30) {
    this.filePath = filePath;
    this.limit = limit;
    this.records = [];
    this.writeQueue = Promise.resolve();
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      this.records = Array.isArray(data) ? data.slice(0, this.limit) : [];
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("读取历史记录失败：", error.message);
      }
      this.records = [];
    }
    return this.list();
  }

  list() {
    return [...this.records];
  }

  add(record) {
    this.records = [record, ...this.records.filter((item) => item.id !== record.id)].slice(0, this.limit);
    const snapshot = this.list();
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const temporaryFile = `${this.filePath}.${process.pid}.tmp`;
        await fs.writeFile(temporaryFile, JSON.stringify(snapshot, null, 2), "utf8");
        await fs.rename(temporaryFile, this.filePath);
      })
      .catch((error) => console.error("保存历史记录失败：", error.message));
    return this.writeQueue;
  }
}
