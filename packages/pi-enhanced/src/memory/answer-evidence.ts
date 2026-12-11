import type { MemoryRecord } from "./contracts.ts";

// A structured answer can corroborate a weak bilingual vector hit when the passage
// states the requested relationship. A bare occurrence of a topic word is insufficient.
interface AnswerField {
	question: RegExp;
	value: RegExp;
	relation?: RegExp;
	corroboratesCrossLanguageMatch?: boolean;
}

const durationValue =
	/(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百半]+)\s*(?:毫秒|秒|分钟|小时|天|周|星期|个月|年)|\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|[a-z]+ty|an?)\s*[- ]?\s*(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|ms|s|min|h)\b|\b(?:forever|indefinitely|immediately)\b|永久|长期|不保留/iu;
const timeout = /超时|\btime(?:d|s)?[- ]?outs?\b/iu;

const fields: readonly AnswerField[] = [
	{
		question: /周几|星期几|which weekday|what day of the week/iu,
		value: /(?:周|星期|礼拜)[一二三四五六日天末]|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekday|weekend|daily|每天/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /(?:到期|失效|截止)日期|(?:expiration|expiry|due) date/iu,
		value: /\d{4}[-年/]|\d{1,2}月|\b(?:january|february|march|april|may|june|july|august|september|october|november|december|expires?|never)\b|到期|过期|有效期/iu,
	},
	{
		question: /(?:哪种|什么|字符|文件).{0,8}编码|\b(?:encoding|codec)\b/iu,
		value: /\b(?:utf|iso[- ]?8859|ascii|gbk|gb18030|big5|unicode)|\b(?:encoded (?:as|in|with|using)|codec (?:is|named))\s+\S|(?:编码为|编码是|编码采用)\s*\S/iu,
	},
	{
		question: /哪张表|哪个数据表|which (?:database )?table/iu,
		value: /\b(?:table|relation)\b|\b(?:from|into)\s+[\w.]+\s*(?:where|values|;|$)|表|\x60[^\x60]+\x60|\b\w+_\w+\b/iu,
	},
	{
		question: /(?:which|what) (?:[\w-]+ ){0,2}algorithm|哪(?:种|个).*算法|什么算法/iu,
		value: /\b(?:uses?|using|with|via)\s+(?:the\s+)?[A-Z][\w-]+\b|\b(?:algorithm (?:is|named)|compressed with|signed with)\s+(?!the\b|a\b)\w[\w-]*|(?:算法|使用|采用)\s*(?:为|是|[:：])?\s*[a-zA-Z][\w-]+|不(?:加密|压缩|签名)/u,
	},
	{
		question:
			/(?:保留|保存|存储).{0,6}(?:多久|年限|期限|(?:几|多少)(?:年|个月|周|天|小时))|多久.{0,8}(?:删除|过期|清空)|how long.{0,50}(?:kept|retained|stored)/iu,
		value: durationValue,
		relation:
			/保留|保存|存储|删除|过期|清空|\b(?:retain\w*|retention|kept|keep|stored|deleted?|deletion|expire\w*)\b/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question:
			/超时.{0,14}(?:几秒|多少(?:毫秒|秒|分钟)|时长|多久)|(?:how (?:long|many (?:milli)?seconds?)|duration).{0,60}time.?out/iu,
		value: durationValue,
		relation: timeout,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /多久.{0,10}(?:释放|解锁)|how long.{0,60}(?:released|unlocked)/iu,
		value: durationValue,
		relation: /释放|解锁|\b(?:release|unlock)\w*/iu,
	},
	{
		question: /(?:超过|高于|低于|满).{0,4}(?:多少|几).{0,4}(?:元|金额)|(?:above|below|over|under) what amount/iu,
		value: /[$€£¥]\s*\d|\d[\d,.]*\s*(?:美元|元|欧元|英镑|dollars?|euros?|pounds?|USD|EUR|CNY)/iu,
		relation: /超过|高于|低于|起(?:点|步)|\b(?:above|below|over|under|exceed\w*|threshold|at least)\b/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question:
			/(?:几|多少)(?:名|位|个)?[^，？,?]{0,14}(?:签字|签名|审批人)|how many (?:[\w-]+ ){0,3}(?:reviewers?|approvers?|owners? (?:(?:must|should) )?approve|people (?:must |should )?(?:sign|approve))\b/iu,
		value: /(?:\d+|[一二两三四五六七八九十]+)\s*(?:名|位|个人)|\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:\w+\s+){0,2}(?:reviewers?|owners?|approvers?|people|signatures?)\b/iu,
		relation: /签字|签名|审批|复核|审核|\b(?:sign\w*|approv\w*|review\w*)\b/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /序列化格式|seriali[sz]ation format/iu,
		value: /\b(?:json|xml|protobuf|avro|messagepack|cbor|yaml)\b|\bseriali[sz]ed (?:as|using|with|in)\s+[\w-]+|序列化为\s*\S/iu,
	},
	{
		question: /(?:which|what) (?:notification )?topic|(?:哪个|什么)(?:通知)?主题/iu,
		value: /[\w.-]+\s*主题|\btopic (?:named |called )?[\w.-]+|\b[\w.-]+ topic\b/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /水印(?:文字|内容)|what (?:mark|watermark) (?:is|appears)/iu,
		value: /\bwatermark\s+(?:reads|says|is)\s+\S+|\b[A-Z][A-Z0-9_-]+\s+watermark\b|水印(?:为|是|写着)\s*\S/u,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /(?:哪个|哪一个|什么)(?:存储)?桶|(?:which|what) (?:storage )?bucket/iu,
		value: /\bbucket\s+(?:(?:named|called)\s+|[:=]\s*)[\w.-]+|\b[\w]+(?:[-.][\w]+)+\s+bucket\b|\bs3:\/\/|(?:存储桶|桶名)(?:为|是|叫|[:：])\s*\S/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /(?:identifiers?|fields?|keys?).*duplicat|去重.{0,12}(?:字段|键)|(?:字段|键).{0,8}去重/iu,
		value: /去重.{0,30}(?:号|字段|键|组合)|(?:deduplicat|duplicate).{0,60}(?:key|identifier|combination|number)/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question:
			/(?:field|key|column).*partition|partition(?:ing)? (?:field|key)|分区.{0,8}(?:字段|键)|(?:字段|键).{0,18}分区/iu,
		value: /按.{1,24}(?:分到|分区|划分)|\bpartition(?:s|ed|ing)?\b[^.!?]{0,48}?\b(?:by|on)\s+\w|partition key\s+(?:is|=)/iu,
		corroboratesCrossLanguageMatch: true,
	},
	{
		question: /时区|time ?zone/iu,
		value: /时区|\b(?:utc|gmt|timezone|time zone)\b|\b(?:America|Europe|Asia)\/[A-Z]/iu,
	},
	{ question: /日期.{0,10}格式|date (?:pattern|format)/iu, value: /(?:yy|dd)[-/.年]|日期格式|date format/iu },
	{
		question: /超时.{0,20}(?:读哪|用哪|使用哪|使用哪里)|(?:time.?out|times out).*fall.?back/iu,
		value: /(?:超时|失败).{0,45}(?:回退|使用|读取)|\b(?:falls? back|fallback|switches to|uses? (?:the )?(?:last|previous|cached))\b/iu,
		relation: timeout,
		corroboratesCrossLanguageMatch: true,
	},
];

const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const interrogative = /(?:多少|多久|哪|什么|怎么|谁|何时|几)|\b(?:what|which|who|how|where|when|why)\b/iu;

// Only split independent questions. A conditional preamble and a noun list share one answer.
export function questionParts(query: string): string[] {
	const parts = query.split(/\s*(?:[,，;；]\s*(?:and\s+)?|\band\s+(?=(?:what|which|who|how|where|when|why)\b))\s*/iu);
	return parts.length > 1 && parts.length <= 3 && parts.every((part) => interrogative.test(part))
		? parts.map((part) => part.replace(/[?？]+$/u, "").trim())
		: [];
}

const countValue =
	/(?<![\w.-])[+-]?\d+(?:\.\d+)?(?![\w-]|\.\d)|(?:为|是|至|最多|最少)\s*(?:负)?[零一二两三四五六七八九十百千万]+|[零一二两三四五六七八九十百千万]+(?:个|张|件|名|位|条|次|份|辆|台)|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|unlimited|none)\b|无限|不限/iu;

function supplies(field: AnswerField, content: string): boolean {
	if (!field.relation) return field.value.test(content);
	for (const { segment } of sentences.segment(content)) {
		if (field.relation.test(segment) && field.value.test(segment)) return true;
	}
	return false;
}

export function embeddingQuestion(text: string): string {
	if (!/[?？]\s*$/u.test(text) || !fields.some((field) => field.question.test(text))) return text;
	return text.replace(/[?？]+\s*$/u, "").trimEnd();
}

export function focusedQuestion(question: string, field?: string): { text: string; checksField: boolean } | undefined {
	// "What X does [subject] ... for Y?" can match siblings that only mention the subject.
	const target = field && /\b(?:does|do)\b.+?\bfor (.+)$/iu.exec(question)?.[1];
	if (target) return { text: `What ${field} for ${target}`, checksField: true };
	// A weak match on a location or time should also describe the main question.
	const main = /^(.+?)\s+(?:in|inside|on|at|during|near)\s+(?:an?|the)\s+[^?,]+\??$/iu.exec(question)?.[1];
	if (main && main.split(/\s+/u).length >= 4) return { text: main, checksField: false };
	return undefined;
}

export function supportsRequestedAttribute(
	query: string,
	content: string,
	requested: readonly AnswerField[] = fields.filter((field) => field.question.test(query)),
): boolean {
	// Separate facts may supply different fields in a compound question.
	if (requested.length && !requested.some((field) => supplies(field, content))) return false;
	if (!requested.length && !questionParts(query).length) {
		if (
			/^how many\b/iu.test(query) &&
			!/^how many (?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/iu.test(query)
		) {
			// A duration in the passage does not supply a count of items.
			if (!countValue.test(content.replace(new RegExp(durationValue, "giu"), " "))) return false;
		} else if (/多少/iu.test(query) && !countValue.test(content) && !durationValue.test(content)) return false;
		// When alternatives are named, a same-language passage must address a choice.
		const choice =
			/^(?:does|do|is|are|can|should|will)\b.*?\b([\w-]+)\s+or\s+(?:(?:by|in|with|on|the|a)\s+)*([\w-]+)/iu.exec(
				query,
			);
		if (choice && !/\p{Script=Han}/u.test(content)) {
			const words: string[] = content.toLowerCase().match(/[\w-]+/gu) ?? [];
			if (!choice.slice(1).some((word) => words.includes(word.toLowerCase()))) return false;
		}
	}
	if (/\b(?:upload|attachment|file|payload) size\b|(?:上传|附件|文件|载荷).{0,6}大小/iu.test(query))
		return !durationValue.test(content) || /(?:bytes?|[kmgt]i?b|unlimited)\b|字节|不限|无限/iu.test(content);
	const duration = /^how (?:long|many (?:seconds?|minutes?|hours?|days?))\b.*?\b(?:before|after) (.+)/iu.exec(query);
	if (duration && !/\p{Script=Han}/u.test(content)) {
		if (
			!/\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|immediately|never)\b|\d\s*(?:ms|s|m|h)\b/iu.test(
				content,
			)
		)
			return false;
		const words = duration[1].toLowerCase().match(/[a-z]{4,}/gu) ?? [];
		const eventTerms = words.filter(
			(word) => !["that", "this", "each", "with", "from", "have", "been"].includes(word),
		);
		if (
			eventTerms.length &&
			!eventTerms.some((word) => content.toLowerCase().includes(word.replace(/(?:ing|ed|s)$/u, "")))
		)
			return false;
	}
	return true;
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

function contentTerms(text: string): Set<string> {
	const terms = new Set<string>();
	for (const { segment, isWordLike } of segmenter.segment(text.toLowerCase())) {
		if (
			!isWordLike ||
			segment.length < 2 ||
			/^(?:what|which|who|how|many|the|an|and|or|to|in|is|are|do|does|has|have|if|when|it|of|on|for|with|use|什么|哪个|哪种|使用|多少)$/u.test(
				segment,
			)
		)
			continue;
		terms.add(segment.replace(/([a-z]{3,})s$/u, "$1"));
	}
	return terms;
}

export class AnswerEvidence {
	private readonly query: string;
	private readonly fields: readonly AnswerField[];
	private readonly subjectWords: string[];
	private readonly questionTerms: Set<string>;

	constructor(query: string) {
		this.query = query;
		this.fields = fields.filter((field) => field.question.test(query));
		this.questionTerms =
			this.fields.length || !interrogative.test(query) || questionParts(query).length
				? new Set()
				: contentTerms(query);
		// Keep independent evidence for multiple questions. For a single field, use the
		// remaining subject words to distinguish extra facts about different objects.
		const singleField =
			this.fields.length === 1 &&
			!/分别|以及|并且|\b(?:and|or)\s+(?:(?:above|below|at|from)\s+)?(?:what|which|how|who|when|where)\b/iu.test(
				query,
			);
		const subject = singleField ? query.replace(this.fields[0].question, " ").toLowerCase() : "";
		this.subjectWords = [...segmenter.segment(subject)]
			.filter(
				(token) =>
					token.isWordLike &&
					token.segment.length >= 2 &&
					!/^(?:what|which|does|for|the|and|are|how|many|自动|什么|哪个|使用)$/iu.test(token.segment),
			)
			.map((token) => token.segment);
	}

	matchingTerms(content: string): Set<string> {
		if (!this.questionTerms.size) return new Set();
		return new Set([...contentTerms(content)].filter((term) => this.questionTerms.has(term)));
	}

	supports(content: string): boolean {
		return supportsRequestedAttribute(this.query, content, this.fields);
	}

	statesRelationship(content: string): boolean {
		return this.fields.some((field) => field.corroboratesCrossLanguageMatch && supplies(field, content));
	}

	accepts(row: MemoryRecord, first?: MemoryRecord): boolean {
		if (row.type === "preference" || row.type === "working") return true;
		if (!this.supports(row.content)) return false;
		if (first?.type !== "semantic" || row.type !== "semantic" || !this.subjectWords.length) return true;
		if (/\p{Script=Han}/u.test(this.query) !== /\p{Script=Han}/u.test(row.content)) return true;
		const text = row.content.toLowerCase();
		return this.subjectWords.some((word) => text.includes(word));
	}
}
