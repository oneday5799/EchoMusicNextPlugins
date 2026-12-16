// DurableObject 基类替身：真实现的构造函数把 state 挂到 this.ctx、把绑定挂到 this.env。
export class DurableObject {
  constructor(state, env) {
    this.ctx = state;
    this.state = state;
    this.env = env;
  }
}
