'use strict';
const os=require('node:os');
const VIRTUAL_ADAPTER=/(?:vethernet|\bwsl\b|vmware|virtualbox|\bvbox\b|parallels|wintun|wireguard|tailscale|zerotier|loopback|hyper-v|\bdocker\b|openvpn|npcap|clash|mihomo|sing-box|easyconnect|sangfor|anyconnect|fortinet|nordlynx|mullvad|bluetooth|wi-fi direct|^(?:utun|tun|tap|bridge|vmnet)\d*)/i;
function interfaces(value=os.networkInterfaces()){
  const rows=new Map();
  for(const [name,addresses] of Object.entries(value))for(const item of addresses||[]){
    if(item.family!=='IPv4'||item.internal||item.address.startsWith('127.')||item.address.startsWith('169.254.'))continue;
    const row=rows.get(name)||{id:name,name,addresses:new Set(),virtual:VIRTUAL_ADAPTER.test(name)};
    row.addresses.add(item.address);
    rows.set(name,row);
  }
  return [...rows.values()].map(row=>({...row,addresses:[...row.addresses].sort()}))
    .sort((a,b)=>Number(a.virtual)-Number(b.virtual)||a.name.localeCompare(b.name));
}
module.exports={interfaces};
