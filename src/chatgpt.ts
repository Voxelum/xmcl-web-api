export interface ChatGPTChatBody {
  id: string;
  object: string;
  model: string;
  choices: {
    message: { content: string };
    index: number;
    finish_reason: string;
  }[];
}
export interface ChatGPTError {
  error: {
    code: string;
    message: string;
    type: string;
  };
}
export interface ModrinthResponseBody {
  id: string;
  description: string;
  body: string;
  slug: string;
}

export interface Message {
  content: string;
  role: string;
}

export interface ChatGPTBody {
  id: string;
  object: string;
  model: string;
  choices: { text: string; index: number; finish_reason: string }[];
}

export interface ChatOptions {
  messages: Message[];
  api?: string;
  model?: string;
  key?: string;
  [key: string]: any; // Additional parameters
}

export const chat = (
  { messages, api, model, key, ...rest }: ChatOptions,
  checkResponse?: (response: Response) => void,
) => {
  if (!key) throw new Error("Agnes API key is required");
  return fetch(
    api ?? "https://apihub.agnes-ai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${key}`,
      },
      body: JSON.stringify(Object.assign({
        model: model ?? "agnes-2.0-flash",
        messages,
      }, rest)),
    },
  )
    .then((resp) => {
      checkResponse?.(resp);
      return resp.json();
    })
    .then((s) => s as ChatGPTChatBody | ChatGPTError);
};
