package io.github.try2love.codexbridge;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import org.json.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;

/** Private-LAN discovery via mDNS (NsdManager) with UDP broadcast fallback. */
final class LanDiscovery {
 static final String SERVICE_TYPE="_codexbridge._tcp.";
 static final String UDP_DISCOVER_TYPE="codex-bridge-discover";
 static final String UDP_REPLY_TYPE="codex-bridge-here";
 static final int DEFAULT_PORT=8787;
 static final String DONE="";

 static boolean isPrivateLanIpv4(String host){
  return ConnectionDiscovery.isPrivateLanIpv4(host);
 }

 static boolean isPrivateLanOrigin(String url){
  return ConnectionDiscovery.isPrivateLanOrigin(url);
 }

 static Set<Integer> candidatePorts(Collection<String> savedEndpoints){
  LinkedHashSet<Integer> ports=new LinkedHashSet<>();
  if(savedEndpoints!=null){
   for(String endpoint:savedEndpoints){
    if(endpoint==null||!endpoint.startsWith("http://"))continue;
    try{
     int port=new URI(endpoint).getPort();
     if(port>=1&&port<=65535){
      ports.add(port);
      if(ports.size()>=4)break;
     }
    }catch(Exception ignored){}
   }
  }
  if(ports.size()<4)ports.add(DEFAULT_PORT);
  return ports;
 }

 static List<String> parseUdpReply(byte[] data,int length,String expectedDeviceId,String expectedNonce){
  List<String> origins=new ArrayList<>();
  if(data==null||length<=0||length>4096)return origins;
  try{
   JSONObject reply=new JSONObject(new String(data,0,length,StandardCharsets.UTF_8));
   if(!UDP_REPLY_TYPE.equals(reply.optString("type"))||reply.optInt("v")!=1)return origins;
   if(!expectedDeviceId.equals(reply.optString("deviceId"))||!expectedNonce.equals(reply.optString("nonce")))return origins;
   String single=reply.optString("origin","");
   if(isPrivateLanOrigin(single)&&!origins.contains(single))origins.add(single);
   JSONArray list=reply.optJSONArray("origins");
   if(list!=null){
    for(int i=0;i<Math.min(16,list.length());i++){
     String item=list.optString(i,"");
     if(isPrivateLanOrigin(item)&&!origins.contains(item))origins.add(item);
    }
   }
  }catch(Exception ignored){}
  return origins;
 }

 static List<String> udpProbe(String deviceId,Collection<Integer> ports,Collection<InetAddress> targets,
                              long timeoutMs,BooleanSupplier cancelled){
  List<String> found=new ArrayList<>();
  if(deviceId==null||deviceId.isEmpty()||ports==null||ports.isEmpty()||targets==null||targets.isEmpty())return found;
  String nonce=UUID.randomUUID().toString().replace("-","").substring(0,16);
  byte[] payload;
  try{
   payload=new JSONObject()
    .put("type",UDP_DISCOVER_TYPE)
    .put("v",1)
    .put("deviceId",deviceId)
    .put("nonce",nonce)
    .toString().getBytes(StandardCharsets.UTF_8);
  }catch(JSONException e){
   return found;
  }
  try(DatagramSocket socket=new DatagramSocket()){
   socket.setBroadcast(true);
   socket.setSoTimeout(250);
   long began=System.nanoTime();
   long deadline=began+Math.max(300L,timeoutMs)*1_000_000L;
   boolean resent=false;
   sendPackets(socket,payload,targets,ports);
   byte[] buffer=new byte[2048];
   while(!cancelled.getAsBoolean()&&System.nanoTime()<deadline){
    long now=System.nanoTime();
    if(!resent&&now-began>=700_000_000L){
     resent=true;
     sendPackets(socket,payload,targets,ports);
    }
    DatagramPacket packet=new DatagramPacket(buffer,buffer.length);
    try{
     socket.receive(packet);
     List<String> origins=parseUdpReply(packet.getData(),packet.getLength(),deviceId,nonce);
     for(String origin:origins)if(!found.contains(origin))found.add(origin);
     if(!found.isEmpty())break;
    }catch(SocketTimeoutException ignored){
    }catch(Exception ignored){break;}
   }
  }catch(Exception ignored){}
  return found;
 }

 private static void sendPackets(DatagramSocket socket,byte[] payload,Collection<InetAddress> targets,Collection<Integer> ports){
  for(InetAddress target:targets){
   for(Integer port:ports){
    if(port==null||port<1||port>65535)continue;
    try{
     socket.send(new DatagramPacket(payload,payload.length,target,port));
    }catch(Exception ignored){}
   }
  }
 }

 static List<InetAddress> broadcastTargets(){
  LinkedHashSet<InetAddress> targets=new LinkedHashSet<>();
  try{
   Enumeration<NetworkInterface> interfaces=NetworkInterface.getNetworkInterfaces();
   while(interfaces!=null&&interfaces.hasMoreElements()){
    NetworkInterface nif=interfaces.nextElement();
    if(!nif.isUp()||nif.isLoopback())continue;
    for(InterfaceAddress ia:nif.getInterfaceAddresses()){
     InetAddress broadcast=ia.getBroadcast();
     if(broadcast instanceof Inet4Address)targets.add(broadcast);
    }
   }
  }catch(Exception ignored){}
  try{
   targets.add(InetAddress.getByName("255.255.255.255"));
  }catch(Exception ignored){}
  return new ArrayList<>(targets);
 }

 static final class Session {
  final BlockingQueue<String> candidates=new LinkedBlockingQueue<>();
  private final Set<String> seen=Collections.synchronizedSet(new HashSet<>());
  private final String deviceId;
  private final String servicePrefix;
  private final NsdManager nsd;
  private final WifiManager.MulticastLock multicastLock;
  private final ExecutorService threads=Executors.newFixedThreadPool(2);
  private final Queue<NsdServiceInfo> resolveQueue=new ConcurrentLinkedQueue<>();
  private final Object resolveLock=new Object();
  private volatile boolean resolving;
  private volatile boolean stopped;
  private NsdManager.DiscoveryListener discoveryListener;

  private Session(Context ctx,String deviceId){
   this.deviceId=deviceId;
   this.servicePrefix="cmb-"+deviceId.substring(0,Math.min(12,deviceId.length()));
   NsdManager manager=null;
   WifiManager.MulticastLock lock=null;
   if(ctx!=null){
    try{manager=(NsdManager)ctx.getApplicationContext().getSystemService(Context.NSD_SERVICE);}catch(Exception ignored){}
    try{
     WifiManager wifi=(WifiManager)ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
     if(wifi!=null){
      lock=wifi.createMulticastLock("codex-bridge-lan");
      lock.setReferenceCounted(false);
     }
    }catch(Exception ignored){}
   }
   this.nsd=manager;
   this.multicastLock=lock;
  }

  static Session start(Context ctx,String deviceId,Collection<Integer> ports,long timeoutMs){
   Session session=new Session(ctx,deviceId);
   session.begin(ports,timeoutMs);
   return session;
  }

  private void emit(String origin){
   if(stopped||!isPrivateLanOrigin(origin))return;
   if(seen.add(origin))candidates.offer(origin);
  }

  private void begin(Collection<Integer> ports,long timeoutMs){
   if(multicastLock!=null)try{multicastLock.acquire();}catch(Exception ignored){}
   if(nsd!=null){
    discoveryListener=new NsdManager.DiscoveryListener(){
     @Override public void onDiscoveryStarted(String serviceType){}
     @Override public void onServiceFound(NsdServiceInfo service){
      if(stopped||service==null)return;
      String name=service.getServiceName();
      if(name==null||!name.startsWith(servicePrefix))return;
      resolveQueue.offer(service);
      drainResolve();
     }
     @Override public void onServiceLost(NsdServiceInfo service){}
     @Override public void onDiscoveryStopped(String serviceType){}
     @Override public void onStartDiscoveryFailed(String serviceType,int errorCode){}
     @Override public void onStopDiscoveryFailed(String serviceType,int errorCode){}
    };
    try{
     nsd.discoverServices(SERVICE_TYPE,NsdManager.PROTOCOL_DNS_SD,discoveryListener);
    }catch(Exception ignored){
     discoveryListener=null;
    }
   }
   threads.submit(()->{
    long deadline=System.nanoTime()+Math.max(400L,timeoutMs)*1_000_000L;
    try{
     List<String> origins=udpProbe(deviceId,ports,broadcastTargets(),timeoutMs,()->stopped);
     for(String origin:origins)emit(origin);
    }finally{
     if(!stopped){
      long waitUntil=seen.isEmpty()?deadline:Math.min(deadline,System.nanoTime()+400_000_000L);
      while(!stopped&&seen.isEmpty()&&System.nanoTime()<waitUntil){
       try{Thread.sleep(100L);}catch(InterruptedException ignored){break;}
      }
      if(!stopped&&!seen.isEmpty()){
       long grace=Math.min(waitUntil,System.nanoTime()+400_000_000L);
       while(!stopped&&System.nanoTime()<grace){
        try{Thread.sleep(100L);}catch(InterruptedException ignored){break;}
       }
      }
      candidates.offer(DONE);
     }
    }
   });
  }

  private void drainResolve(){
   synchronized(resolveLock){
    if(stopped||resolving||nsd==null)return;
    NsdServiceInfo next=resolveQueue.poll();
    if(next==null)return;
    resolving=true;
    try{
     nsd.resolveService(next,new NsdManager.ResolveListener(){
      @Override public void onResolveFailed(NsdServiceInfo serviceInfo,int errorCode){
       synchronized(resolveLock){resolving=false;}
       drainResolve();
      }
      @Override public void onServiceResolved(NsdServiceInfo info){
       try{
        if(!stopped&&info!=null){
         Map<String,byte[]> attrs=info.getAttributes();
         byte[] idBytes=attrs==null?null:attrs.get("id");
         boolean idOk=idBytes==null||deviceId.equals(new String(idBytes,StandardCharsets.UTF_8));
         InetAddress host=info.getHost();
         int port=info.getPort();
         if(idOk&&host instanceof Inet4Address&&port>=1&&port<=65535){
          emit("http://"+host.getHostAddress()+":"+port);
         }
        }
       }finally{
        synchronized(resolveLock){resolving=false;}
        drainResolve();
       }
      }
     });
    }catch(Exception ignored){
     resolving=false;
    }
   }
  }

  boolean isStopped(){return stopped;}

  void cancel(){
   if(stopped)return;
   stopped=true;
   candidates.offer(DONE);
   if(nsd!=null&&discoveryListener!=null){
    try{nsd.stopServiceDiscovery(discoveryListener);}catch(Exception ignored){}
    discoveryListener=null;
   }
   if(multicastLock!=null){
    try{if(multicastLock.isHeld())multicastLock.release();}catch(Exception ignored){}
   }
   threads.shutdownNow();
  }
 }
}
