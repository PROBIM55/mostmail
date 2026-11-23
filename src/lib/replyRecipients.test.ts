import { expect, it } from "vitest";
import type { MessageDetail } from "../ipc/types";
import { replyRecipients } from "./replyRecipients";
const address=(email:string)=>({email,name:null});
const me=address("self@test.local"),from=address("sender@test.local"),other=address("colleague@test.local"),copy=address("cc@test.local");
const incoming={from,to:[me,other],cc:[address(other.email.toUpperCase()),copy,me],isOutgoing:false} as MessageDetail;
it("addresses the selected author by default and keeps copies separate on reply all",()=>{
  expect(replyRecipients(incoming,"reply",new Set([me.email]))).toEqual({to:[from],cc:[]});
  expect(replyRecipients(incoming,"reply_all",new Set([me.email]))).toEqual({to:[from,other],cc:[copy]});
});
it("uses the addressees of your selected sent email",()=>{
  expect(replyRecipients({...incoming,isOutgoing:true,from:me,to:[from,other]},"reply",new Set([me.email]))).toEqual({to:[from,other],cc:[]});
});
