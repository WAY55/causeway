/**
 * zmodem.js 没有随包提供类型声明，这里只声明本应用用到的部分。
 * 字段语义以 node_modules/zmodem.js/src/zsession.js 的 JSDoc 为准。
 */
declare module "zmodem.js" {
  export interface ZmodemFileDetails {
    name: string;
    size?: number | null;
    /** 收包时是 Date，发包时可以是 epoch 秒 */
    mtime?: Date | number | null;
    mode?: number | null;
    files_remaining?: number | null;
    bytes_remaining?: number | null;
  }

  export interface ZmodemOffer {
    get_details(): ZmodemFileDetails;
    accept(opts?: { on_input?: (payload: number[]) => void }): Promise<unknown>;
    skip(): void;
  }

  export interface ZmodemTransfer {
    send(chunk: Uint8Array | number[]): void;
    end(chunk?: Uint8Array | number[]): Promise<void>;
    get_offset(): number;
  }

  export interface ZmodemSession {
    /** 我们自己的角色：send = 远端 rz（我方上传），receive = 远端 sz（我方下载） */
    type: "send" | "receive";
    on(event: string, handler: (...args: never[]) => void): void;
    start(): Promise<void>;
    abort(): void;
    close(): Promise<void>;
    send_offer(params: ZmodemFileDetails): Promise<ZmodemTransfer | undefined>;
  }

  export interface ZmodemDetection {
    get_session_role(): "send" | "receive";
    confirm(): ZmodemSession;
    deny(): void;
  }

  export interface ZmodemSentry {
    consume(input: Uint8Array | number[]): void;
    get_confirmed_session(): ZmodemSession | null;
  }

  export class Sentry implements ZmodemSentry {
    constructor(options: {
      to_terminal: (octets: number[]) => void;
      sender: (octets: number[]) => void;
      on_detect: (detection: ZmodemDetection) => void;
      on_retract: () => void;
    });
    consume(input: Uint8Array | number[]): void;
    get_confirmed_session(): ZmodemSession | null;
  }
}
