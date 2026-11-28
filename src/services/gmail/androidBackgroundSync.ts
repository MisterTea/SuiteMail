import {Capacitor} from '@capacitor/core';
import {androidBackgroundMail} from '@/platform/androidBackgroundMail';
import type {BackgroundMailStatus} from '@/platform/androidBackgroundMail';
import {getAccount} from '../db/accounts';
import {deleteThread} from '../db/threads';
import {getPendingOpsForResource} from '../db/pendingOperations';
import {storeBackgroundGmailThread} from './sync';
export type {BackgroundMailStatus};
export const hasAndroidBackgroundSync=()=>Capacitor.getPlatform()==='android';
export const getBackgroundMailStatus=()=>androidBackgroundMail().status();
export const setBackgroundMailEnabled=(enabled:boolean)=>androidBackgroundMail().configure({enabled});
export const requestUnrestrictedBattery=()=>androidBackgroundMail().requestUnrestrictedBattery();
let importing:Promise<number>|null=null;
export async function importBackgroundMail():Promise<number>{
  if(!hasAndroidBackgroundSync())return 0;
  if(importing)return importing;
  importing=(async()=>{
    const {entries}=await androidBackgroundMail().pending();let imported=0;
    for(const entry of entries){
      try{
        const account=await getAccount(entry.accountId);
        if(account?.is_active && account.provider==='gmail_api'){
          // Preserve queued local edits; the version stays available for the next foreground check.
          if((await getPendingOpsForResource(entry.accountId,entry.threadId)).length)continue;
          if(entry.thread===null)await deleteThread(entry.accountId,entry.threadId);
          else{
            if(entry.thread.id!==entry.threadId)throw new Error('Background mail identifier mismatch');
            await storeBackgroundGmailThread(entry.accountId,entry.thread);
          }
          imported++;
        }
        await androidBackgroundMail().acknowledge({accountId:entry.accountId,threadId:entry.threadId,version:entry.version});
      }catch(error){console.warn('Could not import a background mail download:',error);}
    }
    if(imported)window.dispatchEvent(new Event('suitemail-sync-progress'));
    return imported;
  })().finally(()=>{importing=null;});
  return importing;
}
