<?xml version="1.0" encoding="UTF-8"?>
<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">
  <xsl:output method="xml" encoding="UTF-8" indent="yes" doctype-system="log.dtd"/>
  <xsl:template match="/releases">
    <log xes.version="1849.2016">
      <xsl:for-each select="release">
        <trace>
          <string key="concept:name" value="{@id}"/>
          <xsl:for-each select="step">
            <event>
              <string key="concept:name" value="{@name}"/>
              <date key="time:timestamp" value="{@time}"/>
            </event>
          </xsl:for-each>
        </trace>
      </xsl:for-each>
    </log>
  </xsl:template>
</xsl:stylesheet>
