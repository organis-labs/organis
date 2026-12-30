// Local fixture only. Read from stdin so invitation values never enter argv.
import CoreImage
import Foundation

let data = FileHandle.standardInput.readDataToEndOfFile()
guard data.count < 1024, let generator = CIFilter(name:"CIQRCodeGenerator") else { exit(1) }
generator.setValue(data,forKey:"inputMessage")
generator.setValue("M",forKey:"inputCorrectionLevel")
guard let matrix = generator.outputImage else { exit(1) }
let border = CIImage(color:.white).cropped(to:matrix.extent.insetBy(dx:-5,dy:-5))
let image = matrix.composited(over:border).transformed(by:CGAffineTransform(scaleX:10,y:10))
guard let png = CIContext().pngRepresentation(of:image,format:.RGBA8,colorSpace:CGColorSpaceCreateDeviceRGB())
else { exit(1) }
FileHandle.standardOutput.write(png)
