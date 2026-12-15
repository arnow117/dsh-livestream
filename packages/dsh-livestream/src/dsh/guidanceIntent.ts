// CI verification probe (REQ-030 / FEAT-027-T002): comment only, no runtime
// behavior change. Its sole purpose is to prove that an ordinary
// business-source PR triggers the pull_request regression workflow, and that
// the workflow reports type check plus the four regression groups on it.
import { hasWeatherIntent, type TrustedQueryInput } from './queryTurns';
import { requestsJoke } from './mixedGuidanceReply';

/**
 * Split independent questions without splitting a transport list such as
 * “地铁和公交”. A route must relate its question to a destination; an arrival
 * mentioned merely as a time or shopping context does not establish that link.
 */
export function guidanceQuestionKind(inputs: readonly TrustedQueryInput[]): 'pure' | 'mixed' | null {
  const destination = '(?:接待台|前台|门店|店铺|店面|店里|入口|停车场|停车|本店)';
  const placeQuestion = new RegExp(`${destination}(?:的)?(?:位置|地址)?(?:设立在|设置在|设在|位于|在|是)?(?:哪里|哪儿|哪边|哪|几楼)`);
  const travelQuestion = '(?:怎么样?|如何|怎样|(?:坐|乘|搭|换|骑|开)(?:哪|几|什么)|哪(?:一)?(?:条(?:路|线路|路线)|种(?:方式|交通方式|路线)|路|趟|班)|几(?:路|趟|班)|什么(?:方式|交通方式|路线|车))';
  const arriving = new RegExp(`${travelQuestion}.{0,48}?(?:到店|进店|来店|去店|到(?:达)?(?:门店|店铺|店面|店里|本店|店)|抵达(?:门店|店铺|店面|店里|本店|店))`);
  const locating = new RegExp(`${travelQuestion}.{0,32}?(?:去|找|到|进|停).{0,16}?${destination}`);
  const routeFromPlace = new RegExp(`(?:到店|进店|${destination})(?:的|这边的|具体的)?(?:怎么走|如何走|怎样走|路线|地址|位置)`);
  const routeQuestion = /^(?:请问)?\s*(?:路线|地址|位置)(?:在|是)?(?:哪里|哪儿|在哪|怎么走|如何走|怎样走|是什么|多少|几楼)$|(?:怎么|如何|怎样)(?:才能|可以|能|要)?停车/;
  // Bind an evaluative question to its subject, independent of the number of
  // modifiers. A conjunction starts another request, and a movement predicate
  // after the question word asks for directions even in a weather context.
  const evaluation = /(?:天气|气温|温度|预报|价格|售价)(?:(?!以及|还有|另外|请问|然后|怎么|如何|怎样|多少|几度|吗|呢).)*?(?:怎么样|如何|怎样)(?!才能|才可以|可以|能到|从|坐|乘|搭|骑|走|打车|到店|进店|导航)/g;
  // A manner question directly governing travel takes precedence over an
  // earlier topic. Remove only that phrase when looking for a second request.
  const directTravel = /(?:怎么样?|如何|怎样)(?:才能|可以|能够|能)?(?:最|更|尽)?(?:快|早|方便|安全|省钱|省时|快捷|顺利|直接)?(?:地|点|一些|一点)?(?:到店|进店|来店|去店|到达门店|抵达门店)/;
  const isGuidance = (text: string) => {
    // An evaluation of the weather or price consumes its own question word.
    // Keep looking for a separate travel question elsewhere in the clause.
    const travelText = text.split(/(?:我|我们)(?:该|应该|还想问|想问)/).map(part => part.replace(evaluation, '。')).join('。');
    return directTravel.test(text) || placeQuestion.test(text) || travelText.split(/。|要不要|是否|决定|考虑/).some(part => arriving.test(part) || locating.test(part))
      || routeFromPlace.test(text) || routeQuestion.test(text);
  };
  const nonRouteQuestion = (clause: string) => {
    const text = clause.replace(directTravel, '');
    // Catalog matching needs an authorized catalog snapshot, unavailable at
    // turn admission. Here only the independent question's scope is inferred;
    // the existing product tools still resolve the item and enforce access.
    const product = /(?:价格|售价|多少钱|多少元|几块钱|库存|有货|缺货|哪一款|哪款)/.test(text);
    const weather = hasWeatherIntent(text) && /(?:天气|气温|温度|预报).{0,12}(?:如何|怎样|怎么样|多少|几度|吗|呢)|(?:哪里|哪儿|是否|会不会|有没有).{0,12}(?:下雨|下雪|降水)|(?:几度|冷不冷|热不热)/.test(text);
    const joinedQuestion = /(?:和|以及|还有).{1,24}(?:如何|怎样|怎么样|多少|好不好|哪个好|是什么|有没有)/.test(text);
    return product || weather || joinedQuestion || requestsJoke([{ participant: '', text }]);
  };
  // Only a place fragment qualifying the following travel question may be
  // absorbed. A new request such as “从现在开始给我讲个笑话” is independent.
  const originFragment = /^(?:请问)?(?:从|自).{1,24}$/;
  let route = false;
  let other = false;
  for (const { text } of inputs) {
    const clauses = text.split(/[，,。；;！？!?\n]|顺便|同时|并且|另外/)
      .map(part => part.trim()).filter(part => part && !/^(?:你好|您好|嗨|请问)$/.test(part));
    const routes = clauses.map(isGuidance);
    const hasRouteInInput = routes.some(Boolean);
    route ||= hasRouteInInput;
    other ||= clauses.some((clause, index) => routes[index] ? nonRouteQuestion(clause)
      : !(routes[index - 1] && /^(?:请问)?(?:怎么|如何|怎样)走$/.test(clause))
        && !(routes[index + 1] && originFragment.test(clause) && !nonRouteQuestion(clause)));
  }
  return !route ? null : other ? 'mixed' : 'pure';
}
