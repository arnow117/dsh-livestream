import React from 'react';
import { createRoot } from 'react-dom/client';
import { PublicChatSettingsPanel } from '../../src/publicChat/PublicChatSettingsPanel';
import { DEFAULT_PUBLIC_CHAT_SETTINGS } from '../../src/publicChat/settings';

const state: any = { available:true, historyAvailable:true, starting:false, transportKind:'session_http',
  liveConnected:true, login:{state:'authenticated',revision:2,principalUid:'42'}, hold:false, grant:null,
  identity:{accountRecordId:'fixture',roomId:'12345',principalUid:'42',platformRoomId:'987',qualified:true},
  singleTrial:{captureId:null,busy:false,consumed:false},messages:[],controls:[] };
const calls: unknown[]=[];
let finish: ((value: {ok:boolean}) => void) | null = null;
(window as any).singleFixture = { state, calls, finish:() => finish?.({ok:false}) };
const onAction = (input: Record<string, unknown>) => {
  calls.push(input);
  if (input.action === 'authorize-single') return new Promise<{ok:boolean}>((resolve) => { finish=resolve; });
  return Promise.resolve({ok:true});
};
createRoot(document.getElementById('root')!).render(
  <PublicChatSettingsPanel saved={{...DEFAULT_PUBLIC_CHAT_SETTINGS,enabled:true}} targetKey="douyin:12345"
    onSave={async () => {}} onView={async () => structuredClone(state)} onAction={onAction} />
);
