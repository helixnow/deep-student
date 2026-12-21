import { invoke } from '@tauri-apps/api/core';
import type { Question, QuestionImage } from '@/api/questionBankApi';
import { fetchQuestionImageContent } from '@/components/questionImageLoader';
import { parseMatchingData, parseOrderingData } from '@/components/question-types/structured';
import { isAnswerQuestionImage, isStemQuestionImage, paperAnswer } from './paperDocument';

interface CardLabels {
  answer: string;
  explanation: string;
  noAnswer: string;
  missingImage: string;
}

function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function questionLines(question: Question): string[] {
  const lines = (question.materials ?? []).map(material => material.content.trim());
  lines.push(question.content.trim());
  const list = (items: { key: string; content: string }[]) =>
    items.map(item => `${item.key}. ${item.content}`).join('\n');
  const matching = question.questionType === 'matching' && parseMatchingData(question.structured_data);
  const ordering = question.questionType === 'ordering' && parseOrderingData(question.structured_data);
  if (matching) lines.push(list(matching.left), list(matching.right));
  else if (ordering) lines.push(list(ordering.items));
  else if (question.options?.length) lines.push(list(question.options));
  return lines;
}

export async function questionFlashcard(question: Question, labels: CardLabels) {
  const pictures = [
    ...(question.materials ?? []).flatMap(material => material.images ?? []),
    ...(question.images ?? []),
  ];
  const refs = new Map<string, string>();
  const face = async (lines: string[], images: QuestionImage[]) => {
    const text = lines.filter(Boolean).join('\n\n');
    if (!images.length) return text;
    const html = [escapeHtml(text).replace(/\n/g, '<br>')];
    for (const image of images) {
      const key = JSON.stringify([image.id, image.hash]);
      let ref = refs.get(key);
      if (!ref) {
        // Some historical img_ IDs only resolve via the question attachment
        // reader. Card faces load file IDs, so persist those blobs in VFS first.
        try {
          const data = await fetchQuestionImageContent(image.id, image.hash);
          if (!data.found || !data.content) throw new Error();
          const fileId = image.id.startsWith('file_') ? image.id :
            (await invoke<{ sourceId: string }>('vfs_upload_attachment', {
              params: { name: image.name, mimeType: image.mime, base64Content: data.content },
            })).sourceId;
          if (!fileId) throw new Error();
          ref = `vfs://${fileId}`;
          refs.set(key, ref);
        } catch {
          throw new Error(labels.missingImage);
        }
      }
      html.push(`<img src="${escapeHtml(ref)}" alt="${escapeHtml(image.name)}">`);
    }
    return html.join('<br>');
  };
  const answer = paperAnswer({
    question_type: question.questionType, answer: question.answer, structured_data: question.structured_data,
  }).trim() || question.answer?.trim();
  const back = [
    answer ? labels.answer + answer : '',
    question.explanation?.trim() ? labels.explanation + question.explanation.trim() : '',
  ];
  const frontImages = pictures.filter(isStemQuestionImage);
  const answerImages = pictures.filter(isAnswerQuestionImage);
  if (!back.some(Boolean) && !answerImages.length) back.push(labels.noAnswer);
  return {
    front: await face(questionLines(question), frontImages),
    back: await face(back, answerImages),
    images: [...new Set(refs.values())],
    tags: [...(question.tags ?? [])],
  };
}
