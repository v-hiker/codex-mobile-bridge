import io.github.try2love.codexbridge.MobileRelease;
public class MobileReleaseTests {
 static void check(boolean value){if(!value)throw new AssertionError();}
 public static void main(String[] args){
  String repository=args.length==0?"try2love/codex-mobile-bridge":args[0];
  String other=repository.startsWith("try2love/")?"v-hiker/codex-mobile-bridge":"try2love/codex-mobile-bridge";
  check(MobileRelease.REPOSITORY.equals(repository));
  check(MobileRelease.API.equals("https://api.github.com/repos/"+repository+"/releases?per_page=100"));
  String v="2.0.0-preview.2",name=MobileRelease.asset(v),url=new MobileRelease(v,"").download;
  String expectedPage="https://github.com/"+repository+"/releases/tag/v"+v;
  check(new MobileRelease(v,"").page().equals(expectedPage));
  check(url.equals("https://github.com/"+repository+"/releases/download/v"+v+"/"+name));
  check(MobileRelease.acceptsGatewayRepository("https://github.com/"+repository));
  check(!MobileRelease.acceptsGatewayRepository("https://github.com/"+other));
  check(!MobileRelease.acceptsGatewayRepository(""));
  check(MobileRelease.acceptsGatewayRepository(null)==repository.startsWith("try2love/"));
  check(!MobileRelease.isDownload(url.replace(repository,other)));
  check(!MobileRelease.eligible("2.0.0-preview.1","v"+v,false,true,name,url.replace(repository,other)));
  check(MobileRelease.eligible("2.0.0-preview.1","v"+v,false,true,name,url));
  check(!MobileRelease.eligible("1.4.0","v"+v,false,true,name,url));
  check(!MobileRelease.eligible("1.4.0","v"+v,false,false,name,url));
  check(!MobileRelease.eligible(v,"v"+v,false,true,name,url));
  check(!MobileRelease.eligible("2.0.0-preview.1","v"+v,true,true,name,url));
  check(!MobileRelease.eligible("2.0.0-preview.1","v"+v,false,true,"other.apk",url));
  check(!MobileRelease.eligible("2.0.0-preview.1","v"+v,false,true,name,"https://evil.example/update.apk"));
  check(!MobileRelease.eligible("2.0.0-preview.1","v2.0.0-preview.02",false,true,name,url));
  check(MobileRelease.compare("2.0.0-preview.10","2.0.0-preview.9")>0);
  check(MobileRelease.compare("2.0.0","2.0.0-preview.99")>0);
  check(MobileRelease.compare("2.1.0-preview.1","2.0.0")>0);
  check(MobileRelease.channel("2.0.0-preview.1").equals("preview"));
  check(MobileRelease.channel("2.0.0").equals("stable"));
  check(MobileRelease.isDownload(url));
  check(!MobileRelease.isDownload("https://evil.example/releases/download/v"+v+"/"+name));
  check(MobileRelease.redirectAllowed("https://objects.githubusercontent.com/github-production-release-asset-1/example"));
  check(!MobileRelease.redirectAllowed("https://evil.example/update.apk"));
  System.out.println("Java: mobile release channel, version and asset checks passed");
 }
}
