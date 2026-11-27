// SSE（Server-Sent Events）字节流解码器。
// 把「网络字节块」解码成「一条条完整事件」，供各家协议共用。
//
// 为什么不能直接按行 split：一个 TCP 包可能把一条 data 切成两半，也可能
// 一个包里夹着好几条事件；还要处理 CRLF、注释行（: 开头）、多个 data: 行
// 和 [DONE]。这里的做法和 deepseek.js 原版一致 —— 先攒 buffer，只处理
// 完整行，剩下的留着下一轮。
function createSSEDecoder(onEvent) {
  const decoder = new TextDecoder();
  let buf = '';            // 还没遇到换行的残余字节（已解码）
  let dataLines = [];      // 当前事件的 data 行
  let eventName = '';      // 当前事件的 event:
  let lastId = '';         // 当前事件的 id:

  function dispatch() {
    if (dataLines.length) {
      onEvent({ event: eventName, data: dataLines.join('\n'), id: lastId });
    }
    dataLines = [];
    eventName = '';
    lastId = '';
  }

  function handleLine(raw) {
    // 去掉行尾可能残留的 \r（CRLF 是规范里允许的）
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;

    if (line === '') {
      // 空行 = 一个事件结束
      dispatch();
    } else if (line.startsWith(':')) {
      // 注释行（服务器常用 : ping 保活），跳过
    } else if (line.startsWith('data:')) {
      // data: 后如果紧跟一个空格要去掉（规范）
      let v = line.slice(5);
      if (v.startsWith(' ')) v = v.slice(1);
      dataLines.push(v);
    } else if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('id:')) {
      lastId = line.slice(3).trim();
    }
    // retry: 之类的其他字段本项目用不到，忽略
  }

  return {
    // 喂进来一段网络字节，可能触发零到多条事件
    push(bytes) {
      buf += decoder.decode(bytes, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    },
    // 流结束时调用：flush 解码器，把最后没换行的内容也处理掉
    end() {
      buf += decoder.decode(); // stream:false，flush
      if (buf) {
        handleLine(buf);
        buf = '';
      }
      dispatch();
    },
  };
}

module.exports = { createSSEDecoder };
