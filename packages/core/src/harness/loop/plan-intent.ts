export type PlanTurnIntent = "new_request" | "direct_implementation" | "approve" | "resume" | "revise" | "reject" | "ignore" | "discuss";

const asksAboutPlan = /^(?:想|再)?(?:查看|看看|查询|解释|总结|回顾|说说|汇报|告诉我)(?:一下)?(?:这[个份]|该|当前|之前的|上次的|那[个份])?(?:计划|方案)(?:$|[？?]|(?:的)?(?:结果|进度|状态|内容|细节))|^(?:(?:这[个份]|该|当前|之前的|上次的|那[个份])(?:计划|方案)|(?:计划|方案)(?:的)?(?=结果|进度|状态|执行到|做完|完成了|怎么样|怎么看|是否)).*(?:结果|进度|状态|执行到|做完|完成了|怎么样|怎么看|是否)|^(?:what|how|show|explain|review)\b.*\b(?:this|the current|the previous) (?:plan|proposal)\b/i;
const asksAboutPreviousWork = /^(?:上次|上一轮|之前|刚才).{0,40}(?:结果|进度|状态|完成了|做完了).*(?:[？?]|是什么|怎么样|如何|了吗)$/;
const skipsPlan = /(?:放弃|忽略|跳过|无视|不走|不按|不采用|不用(?:再)?|无需|不必|不要(?:再)?|别(?:再)?|先不管)\s*(?:(?:另行|生成|制定|沿用|等|做|出)\s*)?(?:(?:这个|这份|该|当前|旧|已有|现有|上一版|刚才的|之前的|原)(?:的)?\s*)?(?:计划|方案|规划)|\b(?:skip|ignore|without) (?:(?:the|this|any) )?(?:(?:old|previous|existing) )?(?:plan(?:ning)?|proposal)\b/i;
const implementsCode = /直接(?:改|实施|实现|修|写|动手)|^[\s，,、：:；;]*(?:然后|并|and\b)?\s*(?:改代码|修改|实施|实现|修复|(?:implement|fix|edit|change the code|code directly)\b)/i;
const noCodeChanges = /(?:不要|先别|先不|暂不)(?:实际)?(?:改|修改|动)代码|\b(?:do not|don't) (?:edit|implement)\b/i;
const asksQuestion = /^(?:如何|怎么|为什么|能否|是否|how\b|why\b|can (?:you|we)\b).*[？?]$/i;
const approvesPlan = /^(?:批准(?:执行|并执行)?|(?:批准|同意)(?:这份|这个|此|该|当前)?(?:计划|方案)(?:[，,]?\s*(?:并)?执行)?|同意执行|approve(?: (?:the|this) plan)?)$/i;
const followsPlan = /^(?:(?:按照?|照着?|根据)(?:这个|这份|该|当前|上面的?|刚才的|之前的|原)?(?:计划|方案)(?:直接)?(?:做|执行|实施|实现|改代码)(?:吧)?|(?:执行|实施|落实)(?:这个|这份|该|当前|刚才的|上面的?)?(?:计划|方案)(?:吧)?|(?:approve and execute|execute|implement|go ahead with|proceed with) (?:the|this) (?:plan|proposal))$/i;
const resumesPlan = /^(?:继续(?:执行)?(?:这个|这份|该|当前|原|之前的)?(?:计划|方案|上一项|处理下一步)|把(?:还)?没完成的部分完成掉|resume (?:the |this )?(?:plan|previous task))$|[，,]\s*继续(?:执行)?(?:上一项|当前任务|(?:这个|这份|该|当前)?计划)$/i;
const revisesPlan = /^(?:(?:修改|修订|调整|更新|更正|把|给|在|补充)\s*(?:一下|原来的?|上一个|上一版|现有|当前|之前的|刚才的|这个|这份|该|旧|原)?\s*(?:计划|方案)(?=$|[\s，,：:；;]|里|中|的|加|补|改|删|中止)|(?:revise|update) (?:the |this |previous )?(?:plan|proposal)\b)/i;

/** 只识别明确的计划操作；其他请求交给正常任务分解，不因会话存在旧计划而改写。 */
export function planTurnIntent(message: string): PlanTurnIntent {
  const input = message.trim().replace(/[。！.!]+$/, "").trim().replace(/^(?:请|麻烦)\s*/, "");
  const skip = skipsPlan.exec(input);
  if (!noCodeChanges.test(input) && !asksQuestion.test(input)
    && ((skip && implementsCode.test(input.slice(skip.index + skip[0].length)))
    || /^(?:那就)?直接(?:改|修改)代码(?:$|[，,：:\s])/.test(input))) return "direct_implementation";
  if (/^(?:(?:忽略|跳过|无视)(?:这个|这份|该|当前|旧|已有)?(?:计划|方案)|(?:skip|ignore) (?:the|this) plan)$/i.test(input)) return "ignore";
  if (/^(?:reject(?: the plan)?|(?:拒绝|取消|放弃)(?:这个|这份|该|当前|旧|已有)?(?:计划|方案)|拒绝|不同意|取消)$/i.test(input)) return "reject";
  if (approvesPlan.test(input) || followsPlan.test(input)) return "approve";
  if (isPlanStart(input)) return "resume";
  if (/[？?]$/.test(input) && /(?:这[个份]|该|当前|之前的|上次的)(?:计划|方案)|\b(?:this|the previous) (?:plan|proposal)\b|^(?:继续|实施|开始执行|continue|proceed)/i.test(input)) return "discuss";
  if (resumesPlan.test(input)) return "resume";
  if (revisesPlan.test(input)
    || /^(?:把第[0-9一二三四五六七八九十]+步(?:改为|改成|删掉)|在第[0-9一二三四五六七八九十]+步(?:前|后)(?:加|补)|补充(?:一下)?(?:回滚|验证|测试|风险)(?:方案|步骤|方式|说明|策略)$)/.test(input)) return "revise";
  if (asksAboutPlan.test(input) || asksAboutPreviousWork.test(input)
    || /^(?:我想再看看|我再看看|再看看|继续吧?|开始|实施|执行|可以|好(?:的|吧)?|嗯+|行|收到|同意|没问题|听你的|ok(?:ay)?|yes|sure|continue|proceed|go ahead)(?:[，,]\s*(?:听你的|再看看|我知道了|没问题))?$/i.test(input)) return "discuss";
  return "new_request";
}

export function usesPlanExecution(intent: PlanTurnIntent): boolean {
  return intent === "approve" || intent === "resume";
}

export function isPlanStart(input: string): boolean {
  return /^(?:开始执行|start execution)[。！.!\s]*$/i.test(input.trim());
}
