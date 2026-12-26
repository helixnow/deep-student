import { useCallback, useMemo, useState } from 'react';
import { parseImageAnswerEnvelope, type ImageAnswerPayload, type SubmitResult } from '@/api/questionBankApi';

interface Attempt {
  sessionId: string;
  practiceSessionKey: string | null;
  questionId: string | undefined;
  qType: string;
  fillBlankCount: number;
  orderingItemsSignature: string;
}

interface Submission {
  owner: Attempt;
  result: SubmitResult | null;
  imageAnswer: ImageAnswerPayload | null;
}

function initialSubmission(owner: Attempt, userAnswer?: string | null): Submission {
  return { owner, result: null, imageAnswer: parseImageAnswerEnvelope(userAnswer ?? null) };
}

/** 答案图和判题结果归属同一次做题。切题的首帧就必须停止展示和读取上一题的答案。 */
export function useQuestionBankSubmission(
  { sessionId, practiceSessionKey, questionId, qType, fillBlankCount, orderingItemsSignature }: Attempt,
  userAnswer?: string | null,
) {
  // 同题刷新保留当前作答，离开后返回则是新一轮，不能接收前一轮的迟到结果。
  const owner = useMemo(() => ({
    sessionId, practiceSessionKey, questionId, qType, fillBlankCount, orderingItemsSignature,
  }), [sessionId, practiceSessionKey, questionId, qType, fillBlankCount, orderingItemsSignature]);
  const [submission, setSubmission] = useState(() => initialSubmission(owner, userAnswer));
  if (submission.owner !== owner) {
    setSubmission(initialSubmission(owner, userAnswer));
  }

  const submit = useCallback((result: SubmitResult, imageAnswer: ImageAnswerPayload | null) => {
    setSubmission(previous => previous.owner === owner ? { owner, result, imageAnswer } : previous);
  }, [owner]);

  const revise = useCallback((patch: Partial<SubmitResult>) => {
    setSubmission(previous => previous.owner === owner && previous.result
      ? { ...previous, result: { ...previous.result, ...patch } }
      : previous);
  }, [owner]);

  const retry = useCallback(() => setSubmission(initialSubmission(owner)), [owner]);
  return {
    attempt: owner,
    submitResult: submission.result,
    submittedImageAnswer: submission.imageAnswer,
    submit, revise, retry,
  };
}
