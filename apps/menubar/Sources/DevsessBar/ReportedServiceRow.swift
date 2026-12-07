import AppKit
import SwiftUI

struct ReportedServiceRow: View {
    let reported: RunReportedService
    let stopping: Bool

    private var child: ReportedService { reported.child }
    private var memoryLabel: String? { ServiceRowLabels.memory(for: reported, stopping: stopping) }

    var body: some View {
        HStack(spacing: ServiceRowGeometry.spacing) {
            Circle().fill(reported.state.statusColor().opacity(0.7))
                .frame(width: ServiceRowGeometry.indicatorSize, height: ServiceRowGeometry.indicatorSize)
            Text(child.name)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let memoryLabel {
                Text(memoryLabel)
                    .monospacedDigit()
                    .lineLimit(1)
                    .frame(width: ServiceRowGeometry.columnWidth, alignment: .trailing)
                    .padding(.trailing, ServiceRowGeometry.memoryTrailingGap)
            }
            if let ports = child.ports {
                Text(ports.keys.sorted().compactMap { ports[$0] }.map { ":\($0)" }.joined(separator: " "))
                    .monospacedDigit()
                    .lineLimit(1)
                    .frame(minWidth: memoryLabel != nil ? ServiceRowGeometry.columnWidth : nil, alignment: .trailing)
            } else if memoryLabel != nil {
                Color.clear.frame(width: ServiceRowGeometry.columnWidth)
            }
        }
        .font(.system(size: 12))
        .foregroundStyle(Color(nsColor: .secondaryLabelColor))
        .padding(.leading, ServiceRowGeometry.horizontalInset)
        .padding(.trailing, ServiceRowGeometry.horizontalInset)
        .frame(height: ServiceRowGeometry.height)
        .allowsHitTesting(false)
    }
}
